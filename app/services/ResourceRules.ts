/**
 * The parts of disk, memory and CPU alerts that need no database or network:
 * what Flux asks a server, reading the answer, deciding whether it deserves an
 * alert, and the messages. ResourceMonitor.ts does the rest.
 *
 * WHAT COUNTS
 *   disk     the fullest real disk (ext4, xfs, btrfs...; not /boot, snaps or
 *            tmpfs), by space or by inodes, as `df` shows it. Above the
 *            threshold in two readings in a row (one could be a backup's file
 *            on its way to Dropbox). Told again when it reaches 98%.
 *   memory   above the threshold for MEM_FOR_MS. Also: the kernel stopped a
 *            process because memory ran out (/proc/vmstat oom_kill), at once.
 *   cpu      the average between two readings (about 5 minutes), above the
 *            threshold for CPU_FOR_MS. A build or a backup is a few busy minutes
 *            and stays quiet.
 *
 * Each problem gets one alert, and one when it is over: below the threshold by
 * a margin (CALM), so a value that hovers around it doesn't send one each way.
 * A gap in the readings (the server or Flux was down) starts the count over.
 */

import { duration } from "./AlertRules.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const GB = 1024 ** 3;

const MEM_FOR_MS = 10 * MINUTE_MS;
const CPU_FOR_MS = 15 * MINUTE_MS;
/** How far below the threshold a value must go before the problem is over. */
const CALM = { disk: 5, mem: 5, cpu: 10 } as const;
/** Readings further apart than this aren't in a row. */
const GAP_MS = 15 * MINUTE_MS;
/** The second disk alert. */
const DISK_FULL = 98;
/** Out-of-memory alerts for one server are at least this far apart. */
const OOM_EVERY_MS = 6 * HOUR_MS;

export type ResourceKind = "disk" | "mem" | "cpu";

/** The choices a team has. 0 turns one off. */
export const THRESHOLD_CHOICES = {
    disk: [0, 80, 85, 90, 95],
    mem: [0, 80, 85, 90, 95],
    cpu: [0, 80, 90, 95],
} as const;
export const DEFAULT_THRESHOLDS = { disk: 90, mem: 90, cpu: 90 } as const;
export type Thresholds = Record<ResourceKind, number>;

/** Whether a value is one of the choices for that resource. */
export const isThreshold = (kind: ResourceKind, v: unknown): v is number => (THRESHOLD_CHOICES[kind] as readonly number[]).includes(v as number);

/** A team's thresholds from its alert_settings row (none: the defaults). */
export function thresholdsOf(row: { disk_pct?: unknown; mem_pct?: unknown; cpu_pct?: unknown } | null | undefined): Thresholds {
    const pick = (kind: ResourceKind, v: unknown) => (v !== null && v !== undefined && isThreshold(kind, Number(v)) ? Number(v) : DEFAULT_THRESHOLDS[kind]);
    return { disk: pick("disk", row?.disk_pct), mem: pick("mem", row?.mem_pct), cpu: pick("cpu", row?.cpu_pct) };
}

// ---- what a server reports ----

/**
 * Reads only, as any user, and always exits 0: a server whose login works must
 * never look down because one of these failed. Every line is tagged, so a motd
 * or a missing tool can't shift the rest.
 */
export const METRICS_SCRIPT = [
    `echo "@cpu $(head -n 1 /proc/stat 2>/dev/null)"`,
    `grep -E '^(MemTotal|MemAvailable|SwapTotal|SwapFree):' /proc/meminfo 2>/dev/null | sed 's/^/@mem /'`,
    `echo "@oom $(sed -n 's/^oom_kill //p' /proc/vmstat 2>/dev/null)"`,
    `echo "@load $(cut -d' ' -f1 /proc/loadavg 2>/dev/null) $(nproc 2>/dev/null)"`,
    `echo "@boot $(sed -n 's/^btime //p' /proc/stat 2>/dev/null)"`,
    `df -P -T -B1 2>/dev/null | sed '1d; s/^/@df /'`,
    `df -P -i 2>/dev/null | sed '1d; s/^/@di /'`,
    `dmesg 2>/dev/null | grep -i 'killed process' | tail -n 1 | sed 's/^/@killed /'`,
    "exit 0",
].join("\n");

export interface Disk {
    mount: string;
    size: number;
    used: number;
    /** What non-root users can still write. */
    free: number;
    /** As df shows it: used / (used + free), rounded up. */
    pct: number;
    /** Null when the filesystem has no fixed number (btrfs). */
    inodePct: number | null;
}

export interface Reading {
    /** Jiffies since boot, for the average between two readings. */
    cpu: { total: number; idle: number } | null;
    memTotal: number;
    memFree: number;
    swapTotal: number;
    /** Processes the kernel stopped since boot, or null when it doesn't say. */
    oomKills: number | null;
    load1: number;
    cpus: number;
    /** When the server started (epoch ms). A reboot resets the counters. */
    bootedAt: number;
    disks: Disk[];
    /** The newest process the kernel stopped for memory, when it can be read. */
    killed: string;
}

const REAL_FS = new Set(["ext2", "ext3", "ext4", "xfs", "btrfs", "zfs", "f2fs", "jfs", "reiserfs", "bcachefs"]);
const SKIP_MOUNT = /^\/(boot|snap|efi)(\/|$)/;

export function parseReading(stdout: string): Reading | null {
    const r: Reading = { cpu: null, memTotal: 0, memFree: 0, swapTotal: 0, oomKills: null, load1: 0, cpus: 0, bootedAt: 0, disks: [], killed: "" };
    const mem: Record<string, number> = {};
    const devices = new Map<string, Disk>();
    const inodes = new Map<string, number | null>();

    for (const line of stdout.split("\n")) {
        const [tag, ...rest] = line.trim().split(/\s+/);
        if (tag === "@cpu" && rest[0] === "cpu") {
            const n = rest.slice(1, 9).map(Number);
            if (n.length >= 4 && n.every(Number.isFinite)) r.cpu = { total: n.reduce((a, b) => a + b, 0), idle: n[3] + (n[4] ?? 0) };
        } else if (tag === "@mem" && rest.length >= 2) {
            mem[rest[0].replace(/:$/, "")] = Number(rest[1]) * 1024;
        } else if (tag === "@oom" && /^\d+$/.test(rest[0] ?? "")) {
            r.oomKills = Number(rest[0]);
        } else if (tag === "@load") {
            r.load1 = Number(rest[0]) || 0;
            r.cpus = Number(rest[1]) || 0;
        } else if (tag === "@boot") {
            r.bootedAt = (Number(rest[0]) || 0) * 1000;
        } else if (tag === "@df" && rest.length >= 7) {
            // Filesystem Type 1B-blocks Used Available Capacity Mounted on (which may hold spaces)
            const [device, type, size, used, free, capacity] = rest;
            const mount = rest.slice(6).join(" ");
            if (!REAL_FS.has(type) || SKIP_MOUNT.test(mount) || !/^\d+%$/.test(capacity)) continue;
            const disk: Disk = { mount, size: Number(size), used: Number(used), free: Number(free), pct: parseInt(capacity, 10), inodePct: null };
            // btrfs subvolumes and bind mounts are one disk: keep its shortest path.
            const seen = devices.get(device);
            if (!seen || mount.length < seen.mount.length) devices.set(device, disk);
        } else if (tag === "@di" && rest.length >= 6) {
            inodes.set(rest.slice(5).join(" "), /^\d+%$/.test(rest[4]) ? parseInt(rest[4], 10) : null);
        } else if (tag === "@killed") {
            r.killed = /killed process \d+ \(([^)]{1,64})\)/i.exec(line)?.[1] ?? "";
        }
    }

    r.memTotal = mem.MemTotal ?? 0;
    r.memFree = mem.MemAvailable ?? 0;
    r.swapTotal = mem.SwapTotal ?? 0;
    r.disks = [...devices.values()].map((d) => ({ ...d, inodePct: inodes.get(d.mount) ?? null }));
    // Nothing usable: not Linux, or the shell printed something else entirely.
    return r.cpu || r.memTotal > 0 || r.disks.length > 0 ? r : null;
}

export const memPct = (r: Reading) => (r.memTotal > 0 ? Math.round((1 - r.memFree / r.memTotal) * 1000) / 10 : null);

/** The disk closest to full, by space or by inodes. */
export function fullestDisk(r: Reading): { disk: Disk; pct: number; byInodes: boolean } | null {
    let best: { disk: Disk; pct: number; byInodes: boolean } | null = null;
    for (const disk of r.disks) {
        const byInodes = (disk.inodePct ?? 0) > disk.pct;
        const pct = byInodes ? (disk.inodePct as number) : disk.pct;
        if (!best || pct > best.pct || (pct === best.pct && disk.mount === "/")) best = { disk, pct, byInodes };
    }
    return best;
}

// ---- deciding ----

/** One problem while it lasts. */
export interface Episode {
    /** The first reading above the threshold (epoch ms), 0 when there is none. */
    since: number;
    /** The latest one, to tell readings in a row from a gap. */
    at: number;
    count: number;
    /** 0: the team wasn't told. Disk: 1, then 2 once it is full. */
    alerted: number;
}

export interface ResourceState {
    /** The previous reading's CPU counters, for the average since then. */
    cpu: { total: number; idle: number; at: number; boot: number } | null;
    oom: { kills: number; boot: number; alertedAt: number } | null;
    disk: Episode;
    mem: Episode;
    busy: Episode;
}

const CALM_EPISODE: Episode = { since: 0, at: 0, count: 0, alerted: 0 };
export const FRESH_STATE: ResourceState = { cpu: null, oom: null, disk: { ...CALM_EPISODE }, mem: { ...CALM_EPISODE }, busy: { ...CALM_EPISODE } };

export function readState(raw: unknown): ResourceState {
    try {
        const v = JSON.parse(String(raw ?? ""));
        if (v && typeof v === "object") {
            const ep = (e: unknown): Episode => ({ ...CALM_EPISODE, ...(e && typeof e === "object" ? e : {}) });
            return { cpu: v.cpu ?? null, oom: v.oom ?? null, disk: ep(v.disk), mem: ep(v.mem), busy: ep(v.busy) };
        }
    } catch {
        // A state written by an older version, or none: start over.
    }
    return structuredClone(FRESH_STATE);
}

/** What one reading means. cpuPct is null for the first reading after a start or a reboot. */
export interface Sample {
    at: number;
    cpuPct: number | null;
    memPct: number | null;
    disk: ReturnType<typeof fullestDisk>;
    load1: number;
    cpus: number;
}

export function sampleOf(reading: Reading, prev: ResourceState["cpu"], now: number): Sample {
    let cpuPct: number | null = null;
    const c = reading.cpu;
    if (c && prev && prev.boot === reading.bootedAt && now - prev.at >= 30_000 && now - prev.at <= GAP_MS) {
        const total = c.total - prev.total;
        const idle = c.idle - prev.idle;
        if (total > 0 && idle >= 0) cpuPct = Math.round(Math.max(0, Math.min(1, 1 - idle / total)) * 1000) / 10;
    }
    return { at: now, cpuPct, memPct: memPct(reading), disk: fullestDisk(reading), load1: reading.load1, cpus: reading.cpus };
}

export type ResourceEvent =
    | { kind: "disk"; stage: 1 | 2; since: number }
    | { kind: "disk-back"; since: number }
    | { kind: "mem"; since: number }
    | { kind: "mem-back"; since: number }
    | { kind: "cpu"; since: number }
    | { kind: "cpu-back"; since: number }
    | { kind: "oom"; count: number };

/**
 * The next state, and what deserves telling. Pass each event to markTold once
 * it was raised: only a team that was told about a problem is told when it is over.
 */
export function judgeSample(
    state: ResourceState,
    reading: Reading,
    sample: Sample,
    limits: Thresholds,
): { state: ResourceState; events: ResourceEvent[] } {
    const now = sample.at;
    const next: ResourceState = structuredClone(state);
    const events: ResourceEvent[] = [];

    if (reading.cpu) next.cpu = { ...reading.cpu, at: now, boot: reading.bootedAt };

    // Out of memory: counted by the kernel since boot.
    if (reading.oomKills !== null) {
        const before = state.oom && state.oom.boot === reading.bootedAt ? state.oom.kills : null;
        const alertedAt = state.oom?.alertedAt ?? 0;
        next.oom = { kills: reading.oomKills, boot: reading.bootedAt, alertedAt };
        const count = before === null ? 0 : reading.oomKills - before;
        if (count > 0 && limits.mem > 0 && now - alertedAt >= OOM_EVERY_MS) events.push({ kind: "oom", count });
    }

    const step = (kind: ResourceKind, key: "disk" | "mem" | "busy", value: number | null, forMs: number, minCount: number) => {
        const limit = limits[kind];
        const prev = state[key];
        if (limit <= 0 || value === null) {
            // Turned off, or nothing to judge by: forget it quietly.
            if (limit <= 0) next[key] = { ...CALM_EPISODE };
            return;
        }
        const inRow = prev.count > 0 && now - prev.at <= GAP_MS;
        if (value >= limit) {
            // After a gap the count starts over, but a problem the team knows of keeps its start.
            const ep: Episode = inRow
                ? { ...prev, at: now, count: prev.count + 1 }
                : { since: prev.alerted ? prev.since : now, at: now, count: 1, alerted: prev.alerted };
            next[key] = ep;
            const due = ep.count >= minCount && now - ep.since >= forMs;
            if (kind === "disk") {
                const stage = value >= DISK_FULL && limit < DISK_FULL ? 2 : 1;
                if (due && ep.alerted < stage) events.push({ kind: "disk", stage, since: ep.since });
            } else if (due && ep.alerted === 0) {
                events.push({ kind, since: ep.since } as ResourceEvent);
            }
            return;
        }
        if (prev.alerted > 0) {
            if (value < limit - CALM[kind]) {
                events.push({ kind: `${kind}-back`, since: prev.since } as ResourceEvent);
                next[key] = { ...CALM_EPISODE };
            } else {
                // Still close: the problem isn't over, but the count starts again.
                next[key] = { ...prev, at: now, count: 0 };
            }
            return;
        }
        next[key] = { ...CALM_EPISODE };
    };

    step("disk", "disk", sample.disk?.pct ?? null, 0, 2);
    step("mem", "mem", sample.memPct, MEM_FOR_MS, 2);
    step("cpu", "busy", sample.cpuPct, CPU_FOR_MS, 2);
    return { state: next, events };
}

/** Records that the team was told (or not, when it turned these alerts off). */
export function markTold(state: ResourceState, event: ResourceEvent, told: boolean, now: number): void {
    if (event.kind === "disk") state.disk.alerted = told ? event.stage : 0;
    else if (event.kind === "mem") state.mem.alerted = told ? 1 : 0;
    else if (event.kind === "cpu") state.busy.alerted = told ? 1 : 0;
    else if (event.kind === "oom" && told && state.oom) state.oom.alertedAt = now;
}

// ---- the disk's future ----

/**
 * When the disk fills up at the pace of the last day (epoch ms), or null when
 * it isn't filling, or not fast enough to matter (two weeks or more).
 * `points` are [time, used bytes, size] of the fullest disk.
 */
export function fullAt(points: [number, number, number][], now: number): number | null {
    const recent = points.filter(([t]) => t >= now - 24 * HOUR_MS && t <= now);
    if (recent.length < 6 || recent[recent.length - 1][0] - recent[0][0] < 3 * HOUR_MS) return null;
    // A different disk (resized, or another one is fullest now): not one line.
    const size = recent[recent.length - 1][2];
    const same = recent.filter(([, , s]) => s === size);
    if (same.length < 6) return null;

    // Least squares, in hours, so the numbers stay small.
    const t0 = same[0][0];
    const xs = same.map(([t]) => (t - t0) / HOUR_MS);
    const ys = same.map(([, u]) => u);
    const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
    const my = ys.reduce((a, b) => a + b, 0) / ys.length;
    let num = 0;
    let den = 0;
    for (let i = 0; i < xs.length; i++) {
        num += (xs[i] - mx) * (ys[i] - my);
        den += (xs[i] - mx) ** 2;
    }
    const perHour = den > 0 ? num / den : 0;
    if (perHour <= 0) return null;
    const left = size - same[same.length - 1][1];
    const hours = left / perHour;
    return hours < 14 * 24 ? now + hours * HOUR_MS : null;
}

// ---- messages ----

export function bytes(n: number): string {
    if (n >= 100 * GB) return `${Math.round(n / GB)} GB`;
    if (n >= GB) return `${(n / GB).toFixed(1)} GB`;
    return `${Math.max(0, Math.round(n / 1024 ** 2))} MB`;
}

const where = (mount: string) => (mount === "/" ? "The main disk" : `The disk mounted at ${mount}`);

export function diskText(server: string, d: NonNullable<Sample["disk"]>, stage: 1 | 2, full: number | null, now: number): { title: string; message: string } {
    const title = stage === 2 ? `Disk is full: ${server}` : `Disk almost full: ${server}`;
    if (d.byInodes) {
        return {
            title,
            message:
                `${where(d.disk.mount)} of ${server} has used ${d.pct}% of its inodes, the number of files it can hold, though ${bytes(d.disk.free)} is still free. ` +
                "When none are left, nothing can create a file: uploads, sessions, caches and deploys fail. " +
                "It is usually millions of small cache or session files. Find the folders that hold the most with: sudo du --inodes -x / 2>/dev/null | sort -n | tail",
        };
    }
    const pace = full ? ` At the pace of the last day it is full in about ${duration(full - now)}.` : "";
    return {
        title,
        message:
            `${where(d.disk.mount)} of ${server} is ${d.pct}% full: ${bytes(d.disk.free)} of ${bytes(d.disk.size)} is left.${pace} ` +
            "When it is full, databases stop saving, deploys and backups fail, and logs are lost. " +
            "Delete old backup files and logs, or give the server a bigger disk. To see what takes the space: sudo du -xh / 2>/dev/null | sort -h | tail",
    };
}

export function diskBackText(server: string, d: Sample["disk"]): { title: string; message: string } {
    return { title: `Disk has room again: ${server}`, message: `${where(d?.disk.mount ?? "/")} of ${server} is ${d?.pct ?? 0}% full now.` };
}

export function memText(server: string, r: Reading, pct: number, since: number, now: number): { title: string; message: string } {
    const swap = r.swapTotal > 0 ? "" : " The server has no swap, so nothing softens the blow.";
    return {
        title: `Memory is running out: ${server}`,
        message:
            `${server} has used ${pct}% of its memory or more for ${duration(now - since)}: ${bytes(r.memFree)} of ${bytes(r.memTotal)} is free.` +
            ` When it runs out, the kernel stops the process using the most, often a database or your app.${swap}` +
            " See what uses it with: ps aux --sort=-rss | head. Then restart what leaks, lower its workers, or give the server more memory.",
    };
}

export function memBackText(server: string, pct: number, downMs: number): { title: string; message: string } {
    return { title: `Memory is back to normal: ${server}`, message: `${server} uses ${pct}% of its memory now, after about ${duration(downMs)} above the limit.` };
}

export function oomText(server: string, count: number, killed: string): { title: string; message: string } {
    const what = count === 1 ? "a process" : `${count} processes`;
    return {
        title: `Out of memory: ${server}`,
        message:
            `The kernel on ${server} stopped ${what} in the last few minutes because memory ran out` +
            (killed ? `, most recently ${killed}.` : ".") +
            " If it was your app or a database, it may be down or have restarted: check your sites." +
            " The details are in: sudo journalctl -k | grep -i 'out of memory'",
    };
}

export function cpuText(server: string, s: Sample, since: number, limit: number): { title: string; message: string } {
    const load = s.cpus > 0 ? ` The load average is ${s.load1} on ${s.cpus} ${s.cpus === 1 ? "core" : "cores"}.` : "";
    return {
        title: `CPU is busy: ${server}`,
        message:
            `The CPU of ${server} has been at ${limit}% or more for ${duration(s.at - since)} (${s.cpuPct}% in the last few minutes).${load}` +
            " Sites on it may be slow. See what uses it with: top -o %CPU. A stuck worker, a cron job that overlaps itself or a burst of bots is often the cause.",
    };
}

export function cpuBackText(server: string, pct: number, busyMs: number): { title: string; message: string } {
    return { title: `CPU is back to normal: ${server}`, message: `The CPU of ${server} is at ${pct}% now, after about ${duration(busyMs)} above the limit.` };
}

// ---- history for the server page ----

export interface MetricPoint {
    at: number;
    cpu: number | null;
    mem: number | null;
    disk: number | null;
}

/**
 * Readings averaged into buckets of `bucketMs`, oldest first. The disk takes the
 * fullest value of each bucket: that is the one that matters.
 */
export function bucketed(points: MetricPoint[], bucketMs: number): MetricPoint[] {
    const buckets = new Map<number, { cpu: number[]; mem: number[]; disk: number[] }>();
    for (const p of points) {
        const at = Math.floor(p.at / bucketMs) * bucketMs;
        const b = buckets.get(at) ?? { cpu: [], mem: [], disk: [] };
        if (p.cpu !== null) b.cpu.push(p.cpu);
        if (p.mem !== null) b.mem.push(p.mem);
        if (p.disk !== null) b.disk.push(p.disk);
        buckets.set(at, b);
    }
    const avg = (v: number[]) => (v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10 : null);
    return [...buckets.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([at, b]) => ({ at, cpu: avg(b.cpu), mem: avg(b.mem), disk: b.disk.length ? Math.max(...b.disk) : null }));
}
