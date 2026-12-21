/**
 * Disk, memory and CPU of each server: a reading about every 5 minutes, kept
 * for the server page's history, and an alert when one runs high for a while
 * (the rules are in ResourceRules.ts).
 *
 * There is no extra SSH call: ServerMonitor logs in to every server every few
 * minutes anyway, and that login reads these too (METRICS_SCRIPT). Only logins
 * that worked are recorded, so a server that is down has a gap, not zeros.
 */

import { AlertSetting } from "../models/AlertSetting.js";
import { ServerMetric, type ServerMetricAttributes } from "../models/ServerMetric.js";
import { ServerResource, type ServerResourceAttributes } from "../models/ServerResource.js";
import {
    bucketed, cpuBackText, cpuText, diskBackText, diskText, fullAt, judgeSample, markTold, memBackText, memText, oomText, parseReading,
    readState, sampleOf, thresholdsOf, type MetricPoint, type Reading, type ResourceEvent, type Sample, type Thresholds,
} from "./ResourceRules.js";
import type { Raise } from "./ServerMonitor.js";
import { teamIdOfRow } from "./TeamScope.js";

const KEEP_MS = 8 * 24 * 60 * 60_000;
const PRUNE_EVERY_MS = 6 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

let lastPrune = 0;

interface ServerRow {
    id: number;
    user_id: number;
    team_id: number | null;
    name: string;
}

const tenths = (v: number | null) => (v === null ? null : Math.round(v * 10));
const fromTenths = (v: unknown) => (v === null || v === undefined ? null : Number(v) / 10);

export const ResourceMonitor = {
    async thresholdsOf(teamId: number): Promise<Thresholds> {
        const row = teamId > 0 ? ((await AlertSetting.query().where("team_id", teamId).first()) as Record<string, unknown> | null) : null;
        return thresholdsOf(row);
    },

    /** Records what a login printed (ServerMonitor), and raises what it calls for. Throws only on a database error. */
    async record(server: ServerRow, stdout: string, raise: Raise, now = Date.now()): Promise<void> {
        const reading = parseReading(stdout);
        if (!reading) return;
        const id = Number(server.id);

        const row = (await ServerResource.query().where("server_id", id).first()) as ServerResourceAttributes | null;
        const state = readState(row?.state);
        const sample = sampleOf(reading, state.cpu, now);

        await ServerMetric.create({
            server_id: id,
            at: now,
            cpu: tenths(sample.cpuPct),
            mem: tenths(sample.memPct),
            disk: sample.disk ? sample.disk.pct * 10 : null,
            disk_used: sample.disk ? sample.disk.disk.used : null,
            disk_size: sample.disk ? sample.disk.disk.used + sample.disk.disk.free : null,
            load1: Math.round(reading.load1 * 100),
        });

        const teamId = await teamIdOfRow(server);
        const limits = await ResourceMonitor.thresholdsOf(teamId);
        const { state: next, events } = judgeSample(state, reading, sample, limits);
        for (const event of events) {
            const text = await ResourceMonitor.textOf(event, server, reading, sample, limits, now);
            const key = event.kind === "oom" ? `resource:${id}:oom:${now}` : keyOf(id, event);
            const result = await raise({
                teamId,
                event: "resource",
                subject: `resource:${id}:${event.kind.replace(/-back$/, "")}`,
                key,
                ...text,
                path: `/servers/${id}`,
            });
            markTold(next, event, result !== "off", now);
        }

        const data = { state: JSON.stringify(next) };
        if (row) await ServerResource.update(row.id, data);
        else await ServerResource.create({ server_id: id, ...data });

        if (now - lastPrune > PRUNE_EVERY_MS) {
            lastPrune = now;
            await ServerMetric.query().where("at", "<", now - KEEP_MS).delete();
        }
    },

    async textOf(
        event: ResourceEvent,
        server: ServerRow,
        reading: Reading,
        sample: Sample,
        limits: Thresholds,
        now: number,
    ): Promise<{ title: string; message: string }> {
        const name = server.name;
        switch (event.kind) {
            case "disk": {
                const points = (await ServerMetric.query()
                    .select("at", "disk_used", "disk_size")
                    .where("server_id", Number(server.id))
                    .where("at", ">=", now - DAY_MS)
                    .orderBy("at", "ASC")
                    .get()) as unknown as Pick<ServerMetricAttributes, "at" | "disk_used" | "disk_size">[];
                const line = points
                    .filter((p) => p.disk_used !== null && p.disk_size !== null)
                    .map((p) => [Number(p.at), Number(p.disk_used), Number(p.disk_size)] as [number, number, number]);
                return diskText(name, sample.disk!, event.stage, sample.disk!.byInodes ? null : fullAt(line, now), now);
            }
            case "disk-back":
                return diskBackText(name, sample.disk);
            case "mem":
                return memText(name, reading, limits.mem, event.since, now);
            case "mem-back":
                return memBackText(name, sample.memPct ?? 0, now - event.since);
            case "cpu":
                return cpuText(name, sample, event.since, limits.cpu);
            case "cpu-back":
                return cpuBackText(name, sample.cpuPct ?? 0, now - event.since);
            case "oom":
                return oomText(name, event.count, reading.killed);
        }
    },

    /** Forgets servers that were deleted (ServerMonitor, with the ids that still exist). */
    async forget(ids: Set<number>): Promise<void> {
        const rows = (await ServerResource.all()) as unknown as ServerResourceAttributes[];
        for (const r of rows) {
            if (ids.has(Number(r.server_id))) continue;
            await ServerMetric.query().where("server_id", Number(r.server_id)).delete();
            await ServerResource.delete(r.id);
        }
    },

    /** The server page's history: every reading of the last day, or hourly averages of the last week. */
    async history(serverId: number, range: "24h" | "7d", now = Date.now()): Promise<{ points: MetricPoint[]; bucket_ms: number }> {
        const span = range === "7d" ? 7 * DAY_MS : DAY_MS;
        const rows = (await ServerMetric.query()
            .select("at", "cpu", "mem", "disk")
            .where("server_id", serverId)
            .where("at", ">=", now - span)
            .orderBy("at", "ASC")
            .get()) as unknown as Pick<ServerMetricAttributes, "at" | "cpu" | "mem" | "disk">[];
        const points = rows.map((r) => ({ at: Number(r.at), cpu: fromTenths(r.cpu), mem: fromTenths(r.mem), disk: fromTenths(r.disk) }));
        if (range === "24h") return { points, bucket_ms: 0 };
        const hour = 60 * 60_000;
        return { points: bucketed(points, hour), bucket_ms: hour };
    },
};

/** One alert per problem: its start is in the key (and the stage, for the disk). */
function keyOf(id: number, e: Exclude<ResourceEvent, { kind: "oom" }>): string {
    if (e.kind === "disk") return `resource:${id}:disk:${e.since}:${e.stage}`;
    if (e.kind.endsWith("-back")) return `resource:${id}:${e.kind.replace(/-back$/, "")}:${e.since}:back`;
    return `resource:${id}:${e.kind}:${e.since}`;
}
