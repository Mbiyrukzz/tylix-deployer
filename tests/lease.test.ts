import { test } from "node:test";
import assert from "node:assert/strict";
import { RunnerLease } from "../app/models/RunnerLease.js";
import { Lease } from "../app/services/Lease.js";
import { clipLog, MAX_LOG_CHARS } from "../app/services/DeployLog.js";

// The lease algorithm against an in-memory row that behaves like the database:
// updateWhere only changes the row when every condition matches (one UPDATE).
function fakeTable() {
    let row: { name: string; holder: string; term: number; expires_at: number } | null = null;
    const M = RunnerLease as any;
    M.query = () => {
        const q = { select: () => q, where: () => q, first: async () => (row ? { ...row } : null) };
        return q;
    };
    M.create = async (v: any) => {
        if (row) throw new Error("Duplicate entry");
        row = { ...v };
    };
    M.updateWhere = async (where: any, values: any) => {
        await new Promise((r) => setImmediate(r)); // let racers interleave
        if (!row || row.name !== where.name || row.term !== where.term) return 0;
        Object.assign(row, values);
        return 1;
    };
    return { get: () => row };
}

test("one holder at a time: race, renew, release, lapse", async () => {
    const t = fakeTable();
    const a = new Lease("deploy-runner", "a", 20_000);
    const b = new Lease("deploy-runner", "b", 20_000);
    const won = await Promise.all([a.hold(), b.hold()]);
    assert.equal(won.filter(Boolean).length, 1, "exactly one wins");
    const [holder, other] = won[0] ? [a, b] : [b, a];

    assert.equal(await holder.hold(), true, "the holder renews");
    assert.equal(await other.hold(), false, "a live lease can't be taken");
    assert.equal(holder.holding, true);

    await holder.release();
    assert.equal(t.get()?.holder, "");
    assert.equal(await other.hold(), true, "a released lease is taken at once");

    // The holder stalls past expiry: the other takes over, and the stale one's renewal fails.
    const later = Date.now() + 60_000;
    assert.equal(await holder.hold(later), true);
    assert.equal(await other.hold(later), false);
    assert.equal(other.holding, false);
});

test("ten processes racing: exactly one holds it", async () => {
    fakeTable();
    const leases = Array.from({ length: 10 }, (_, i) => new Lease("deploy-runner", "p" + i, 20_000));
    const won = await Promise.all(leases.map((l) => l.hold()));
    assert.equal(won.filter(Boolean).length, 1);
});

test("a database error never throws, it just means not holding", async () => {
    (RunnerLease as any).query = () => {
        throw new Error("connection lost");
    };
    const lease = new Lease("deploy-runner", "x", 20_000);
    const quiet = console.error;
    console.error = () => {};
    try {
        assert.equal(await lease.hold(), false);
    } finally {
        console.error = quiet;
    }
});

test("deploy logs keep their tail", () => {
    assert.equal(clipLog("short"), "short");
    const long = "a".repeat(MAX_LOG_CHARS) + "THE ERROR\n";
    const clipped = clipLog(long);
    assert.ok(clipped.startsWith("[... earlier output trimmed ...]\n"));
    assert.ok(clipped.endsWith("THE ERROR\n"));
    assert.equal(clipped.length, MAX_LOG_CHARS + "[... earlier output trimmed ...]\n".length);
});
