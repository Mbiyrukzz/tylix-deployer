/**
 * A lease, so that a background loop runs in one process at a time however
 * many processes load it (web workers, the queue worker, the scheduler).
 *
 *   const lease = new Lease("deploy-runner", RUNNER_ID, 20_000);
 *   if (await lease.hold()) { ...do the work only the holder does... }
 *
 * hold() takes the lease when it is free or lapsed and renews it when this
 * process already has it. Every take and renewal bumps `term` with one
 * conditional UPDATE (WHERE name = ? AND term = ?), so when two processes
 * race only one wins. A holder that stalled past expiry and was replaced
 * finds the term changed at its next renewal and stops.
 *
 * Call hold() more often than ttlMs (a third of it is a good pace).
 */

import { RunnerLease } from "../models/RunnerLease.js";

interface Row {
    holder: string;
    term: number | string;
    expires_at: number | string;
}

export class Lease {
    private held = false;

    constructor(
        readonly name: string,
        readonly holder: string,
        readonly ttlMs: number,
    ) {}

    /** True while this process held the lease at its last hold(). */
    get holding(): boolean {
        return this.held;
    }

    /** Takes or renews the lease; resolves to whether this process holds it now. Never throws. */
    async hold(now = Date.now()): Promise<boolean> {
        try {
            const row = await this.read();
            if (!row) return (this.held = false);

            const mine = row.holder === this.holder;
            const lapsed = !row.holder || Number(row.expires_at) <= now;
            if (!mine && !lapsed) return (this.held = false);

            const term = Number(row.term) || 0;
            const changed = await RunnerLease.updateWhere(
                { name: this.name, term },
                { holder: this.holder, term: term + 1, expires_at: now + this.ttlMs },
            );
            return (this.held = Number(changed) === 1);
        } catch (error) {
            console.error(`[lease] ${this.name}: couldn't hold the lease:`, error instanceof Error ? error.message : error);
            return (this.held = false);
        }
    }

    /** Gives the lease up (on shutdown), so another process takes over at once. Never throws. */
    async release(): Promise<void> {
        if (!this.held) return;
        this.held = false;
        try {
            const row = await this.read();
            if (!row || row.holder !== this.holder) return;
            await RunnerLease.updateWhere(
                { name: this.name, term: Number(row.term) || 0 },
                { holder: "", term: (Number(row.term) || 0) + 1, expires_at: 0 },
            );
        } catch (error) {
            console.error(`[lease] ${this.name}: couldn't release the lease:`, error instanceof Error ? error.message : error);
        }
    }

    /** The lease row, created (free) the first time. */
    private async read(): Promise<Row | null> {
        const find = () =>
            RunnerLease.query().select("holder", "term", "expires_at").where("name", this.name).first() as Promise<Row | null>;
        const row = await find();
        if (row) return row;
        try {
            await RunnerLease.create({ name: this.name, holder: "", term: 0, expires_at: 0 });
        } catch {
            // Another process created it first (the name is unique).
        }
        return find();
    }
}
