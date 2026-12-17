/**
 * A running deployment's log, and the "a site's deploy changed" signal.
 *
 * Writing: the runner (SiteDeployer) appends only the output that is new since
 * its last save, as one small row in deployment_log_chunks. When the
 * deployment ends it writes the full log to the deployment and site rows once
 * and calls clear(). Before this, every save rewrote the whole log (up to
 * 200 KB) on both rows every 2 seconds.
 *
 * Reading: anything that shows a running deploy's log (the API, the live
 * "sitedeploy" channel) calls liveLog(), or after() for only the new part.
 *
 * Signal: notify(siteId) publishes on the app's store (database or Redis,
 * shared by every process), so the channel process, wherever it runs, learns
 * about a change at once instead of polling every site row every second.
 *
 * Must not import SiteDeployer: importing that starts the deploy runner.
 */

import { getStore } from "@tylix/core";
import { DeploymentLogChunk } from "../models/DeploymentLogChunk.js";

/** The same limit as the deployment and site rows (MEDIUMTEXT, keep the tail). */
export const MAX_LOG_CHARS = 200_000;
const TRIMMED = "[... earlier output trimmed ...]\n";

/** Keeps the tail of a log, where the error is. */
export function clipLog(text: string): string {
    if (text.length <= MAX_LOG_CHARS) return text;
    return TRIMMED + text.slice(-MAX_LOG_CHARS);
}

export const DEPLOY_TOPIC = "flux.deploys";

interface ChunkRow {
    seq: number;
    body: string;
}

/** One deployment's chunks, as the runner writes them. */
export class ChunkWriter {
    private seq = 0;
    /** Lengths of the chunks still stored, oldest first, to prune past the limit. */
    private sizes: { seq: number; length: number }[] = [];
    private stored = 0;

    constructor(
        private readonly deploymentId: number,
        private readonly siteId: number,
    ) {}

    /** Appends text as the next chunk. Drops the oldest chunks once far past the log limit. */
    async append(body: string): Promise<void> {
        if (!body) return;
        const seq = ++this.seq;
        await DeploymentLogChunk.create({ deployment_id: this.deploymentId, site_id: this.siteId, seq, body });
        this.sizes.push({ seq, length: body.length });
        this.stored += body.length;

        // Readers keep only the last MAX_LOG_CHARS anyway: don't store much more.
        if (this.stored > MAX_LOG_CHARS * 1.5 && this.sizes.length > 1) {
            let upTo = 0;
            while (this.stored > MAX_LOG_CHARS && this.sizes.length > 1) {
                const oldest = this.sizes.shift()!;
                this.stored -= oldest.length;
                upTo = oldest.seq;
            }
            if (upTo) await DeploymentLogChunk.where("deployment_id", this.deploymentId).where("seq", "<=", upTo).delete();
        }
    }
}

export const DeployLog = {
    /** The log of a running deployment so far, and the last chunk read (0 when it has none yet). */
    async live(deploymentId: number): Promise<{ text: string; seq: number; found: boolean }> {
        const rows = (await DeploymentLogChunk.query()
            .select("seq", "body")
            .where("deployment_id", deploymentId)
            .orderBy("seq", "ASC")
            .get()) as unknown as ChunkRow[];
        if (rows.length === 0) return { text: "", seq: 0, found: false };
        const trimmed = Number(rows[0].seq) > 1 ? TRIMMED : "";
        return {
            text: clipLog(trimmed + rows.map((r) => String(r.body ?? "")).join("")),
            seq: Number(rows[rows.length - 1].seq),
            found: true,
        };
    },

    /**
     * The text after chunk `seq`. `gap` is true when chunks in between were
     * pruned, so the caller should send the whole log again instead.
     */
    async after(deploymentId: number, seq: number): Promise<{ text: string; seq: number; gap: boolean }> {
        const rows = (await DeploymentLogChunk.query()
            .select("seq", "body")
            .where("deployment_id", deploymentId)
            .where("seq", ">", seq)
            .orderBy("seq", "ASC")
            .get()) as unknown as ChunkRow[];
        if (rows.length === 0) return { text: "", seq, gap: false };
        return {
            text: rows.map((r) => String(r.body ?? "")).join(""),
            seq: Number(rows[rows.length - 1].seq),
            gap: Number(rows[0].seq) !== seq + 1,
        };
    },

    /**
     * The log to show for a deployment row: the streamed chunks while it runs,
     * else what was saved on the row (or the site row, for old rows).
     */
    async forDeployment(row: { id: number; status: string; log?: unknown }, fallback = ""): Promise<string> {
        if (row.status === "deploying") {
            const live = await this.live(Number(row.id));
            if (live.found) return live.text;
        }
        return String(row.log || fallback || "");
    },

    /** Removes a finished deployment's chunks (its log is on its row now). */
    async clear(deploymentId: number): Promise<void> {
        await DeploymentLogChunk.where("deployment_id", deploymentId).delete();
    },

    /** Chunks of deployments that ended without clearing them (a crash), older than a day. */
    async pruneOrphans(activeIds: number[]): Promise<number> {
        const cutoff = new Date(Date.now() - 24 * 60 * 60_000).toISOString().slice(0, 19).replace("T", " ");
        let q = DeploymentLogChunk.where("created_at", "<", cutoff);
        if (activeIds.length > 0) q = q.whereNotIn("deployment_id", activeIds);
        return q.delete();
    },

    /** Tells every process that a site's deploy state or log changed. Never throws. */
    async notify(siteId: number): Promise<void> {
        try {
            await getStore().publish(DEPLOY_TOPIC, { s: Number(siteId) });
        } catch (error) {
            console.error("[deploy-log] notify failed:", error instanceof Error ? error.message : error);
        }
    },

    /** Calls `listener(siteId)` when any process notifies. Returns the store's unsubscribe, if any. */
    async onNotify(listener: (siteId: number) => void): Promise<unknown> {
        return getStore().subscribe(DEPLOY_TOPIC, (message: unknown) => {
            const siteId = Number((message as { s?: unknown } | null)?.s);
            if (siteId > 0) listener(siteId);
        });
    },
};
