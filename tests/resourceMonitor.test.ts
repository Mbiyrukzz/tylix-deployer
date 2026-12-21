import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { AlertSetting } from "../app/models/AlertSetting.js";
import { ServerMetric } from "../app/models/ServerMetric.js";
import { ServerResource } from "../app/models/ServerResource.js";
import {
    FRESH_STATE, METRICS_SCRIPT, bucketed, diskText, fullAt, fullestDisk, judgeSample, markTold, parseReading, readState, sampleOf,
    thresholdsOf, type Reading, type ResourceState,
} from "../app/services/ResourceRules.js";
import { ResourceMonitor } from "../app/services/ResourceMonitor.js";

const MIN = 60_000;
const GB = 1024 ** 3;
const BOOT = 1_700_000_000;

/** What METRICS_SCRIPT prints, with the numbers that matter as arguments. */
function output(o: { cpu?: [number, number]; memFreePct?: number; disk?: number; inodes?: number; oom?: number; boot?: number; extra?: string } = {}) {
    const [busy, idle] = o.cpu ?? [1000, 9000];
    const total = 4 * 1024 * 1024; // kB
    const free = Math.round((total * (o.memFreePct ?? 50)) / 100);
    const size = 40 * GB;
    const used = Math.round((size * (o.disk ?? 40)) / 100);
    return [
        `@cpu cpu  ${busy} 0 0 ${idle} 0 0 0 0 0 0`,
        `@mem MemTotal:       ${total} kB`,
        `@mem MemAvailable:   ${free} kB`,
        "@mem SwapTotal:      0 kB",
        "@mem SwapFree:       0 kB",
        `@oom ${o.oom ?? 0}`,
        "@load 1.50 2",
        `@boot ${o.boot ?? BOOT}`,
        `@df /dev/vda1     ext4  ${size} ${used} ${size - used} ${o.disk ?? 40}% /`,
        "@df tmpfs         tmpfs 1000 1000 0 100% /run",
        "@df /dev/vda15    vfat  100 99 1 99% /boot/efi",
        "@df /dev/loop3    squashfs 100 100 0 100% /snap/core/1",
        `@di /dev/vda1 2000000 1000 1999000 ${o.inodes ?? 1}% /`,
        o.extra ?? "",
    ].join("\n");
}

const LIMITS = { disk: 90, mem: 90, cpu: 90 };

test("the script runs on a real Linux machine and its answer is read", () => {
    const r = parseReading(execFileSync("sh", ["-c", METRICS_SCRIPT], { encoding: "utf8" }));
    assert.ok(r, "something usable came back");
    assert.ok(r.cpu && r.cpu.total > 0);
    assert.ok(r.memTotal > 0 && r.memFree > 0 && r.memFree <= r.memTotal);
    assert.ok(r.cpus >= 1 && r.bootedAt > 0);
    for (const d of r.disks) assert.ok(d.pct >= 0 && d.pct <= 100 && !d.mount.startsWith("/boot"), d.mount);
});

test("only real disks count, each once; inodes can be what is full", () => {
    const r = parseReading(
        output({ disk: 50, inodes: 97 }) +
            "\n@df /dev/vdb btrfs 1000 950 50 95% /mnt/data/sub" +
            "\n@df /dev/vdb btrfs 1000 950 50 95% /mnt/data" +
            "\n@df overlay overlay 1000 1000 0 100% /var/lib/docker/overlay2/x/merged" +
            "\n@di /dev/vdb - - - - /mnt/data",
    )!;
    assert.deepEqual(r.disks.map((d) => d.mount), ["/", "/mnt/data"]);
    assert.equal(r.disks[1].inodePct, null, "btrfs has no fixed number of inodes");
    assert.deepEqual([fullestDisk(r)?.disk.mount, fullestDisk(r)?.pct, fullestDisk(r)?.byInodes], ["/", 97, true]);
    assert.equal(parseReading("Welcome to Ubuntu!\nlast login: yesterday"), null);
});

/** Feeds readings every 5 minutes and collects what would be raised. */
function feed(state: ResourceState, readings: string[], limits = LIMITS, start = 1_800_000_000_000, every = 5 * MIN) {
    const raised: string[] = [];
    readings.forEach((out, i) => {
        const now = start + i * every;
        const reading = parseReading(out)!;
        const sample = sampleOf(reading, state.cpu, now);
        const r = judgeSample(state, reading, sample, limits);
        for (const e of r.events) {
            raised.push(e.kind === "disk" ? `disk${e.stage}` : e.kind);
            markTold(r.state, e, true, now);
        }
        state = r.state;
    });
    return { raised, state };
}

test("disk: two readings above the limit, again when full, and once when there is room", () => {
    const at = (disk: number) => output({ disk });
    assert.deepEqual(feed(structuredClone(FRESH_STATE), [at(50), at(93), at(50)]).raised, [], "one high reading is a file on its way out");
    const { raised } = feed(structuredClone(FRESH_STATE), [at(91), at(92), at(95), at(98), at(99), at(88), at(86), at(84), at(91), at(91)]);
    assert.deepEqual(raised, ["disk1", "disk2", "disk-back", "disk1"], "88 and 86 are still close: over at 84");
});

test("memory: high for 10 minutes, or the kernel stopped a process", () => {
    const mem = (pct: number, oom = 0) => output({ memFreePct: 100 - pct, oom });
    assert.deepEqual(feed(structuredClone(FRESH_STATE), [mem(95), mem(95), mem(60)]).raised, [], "5 minutes isn't 10");
    assert.deepEqual(feed(structuredClone(FRESH_STATE), [mem(95), mem(95), mem(95), mem(96), mem(80)]).raised, ["mem", "mem-back"]);

    const oom = feed(structuredClone(FRESH_STATE), [mem(50, 3), mem(50, 4), mem(50, 6), mem(50, 6)]);
    assert.deepEqual(oom.raised, ["oom"], "kills before Flux was looking don't count, and one alert per 6 hours");
    const rebooted = feed(oom.state, [output({ oom: 1, boot: BOOT + 999 })], LIMITS, 1_800_000_000_000 + 7 * 60 * MIN);
    assert.deepEqual(rebooted.raised, [], "a reboot resets the kernel's count");
});

test("cpu: the average between readings, high for 15 minutes", () => {
    // Each reading adds 300 s of jiffies (x100) on one core: busy/idle split as given.
    const cpu = (pcts: number[]) => {
        let busy = 0;
        let idle = 0;
        return pcts.map((p) => output({ cpu: [(busy += p * 300), (idle += (100 - p) * 300)] }));
    };
    assert.deepEqual(feed(structuredClone(FRESH_STATE), cpu([0, 99, 99, 99, 10])).raised, [], "a 15-minute build");
    const busy = feed(structuredClone(FRESH_STATE), cpu([0, 95, 95, 95, 95, 85, 75]));
    assert.deepEqual(busy.raised, ["cpu", "cpu-back"], "85 is close to 90: over at 75");
    assert.equal(busy.state.busy.since, 0);

    const gap = feed(structuredClone(FRESH_STATE), cpu([0, 95, 95, 95, 95]), LIMITS, 1_800_000_000_000, 20 * MIN);
    assert.deepEqual(gap.raised, [], "readings 20 minutes apart say nothing about the minutes between");
});

test("a threshold of 0 turns that alert off; unknown values fall back to the default", () => {
    assert.deepEqual(feed(structuredClone(FRESH_STATE), [output({ disk: 99 }), output({ disk: 99 })], { ...LIMITS, disk: 0 }).raised, []);
    assert.deepEqual(thresholdsOf({ disk_pct: 0, mem_pct: 85, cpu_pct: 42 }), { disk: 0, mem: 85, cpu: 90 });
    assert.deepEqual(thresholdsOf(null), { disk: 90, mem: 90, cpu: 90 });
    assert.deepEqual(readState("not json"), FRESH_STATE);
});

test("the disk's forecast follows the last day, and stays quiet when it isn't filling", () => {
    const now = 1_800_000_000_000;
    const size = 100 * GB;
    const filling = Array.from({ length: 13 }, (_, i) => [now - (12 - i) * 60 * MIN, 80 * GB + i * GB, size] as [number, number, number]);
    // 1 GB an hour and 8 GB left: 8 hours.
    assert.equal(Math.round((fullAt(filling, now)! - now) / (60 * MIN)), 8);
    assert.equal(fullAt(filling.map(([t, , s]) => [t, 80 * GB, s] as [number, number, number]), now), null);
    assert.equal(fullAt(filling.slice(-3), now), null, "too few readings");
    const slow = filling.map(([t, u, s], i) => [t, 80 * GB + i * 1024 ** 2, s] as [number, number, number]);
    assert.equal(fullAt(slow, now), null, "more than two weeks away");

    const d = fullestDisk(parseReading(output({ disk: 92 }))!)!;
    assert.match(diskText("web-1", d, 1, now + 8 * 60 * MIN, now).message, /92% full: 3\.2 GB of 40\.0 GB is left\. At the pace of the last day it is full in about 8 hours\./);
});

test("the week's history is hourly, with the fullest disk of each hour", () => {
    const h = 60 * MIN;
    const points = [
        { at: 0, cpu: 10, mem: 50, disk: 40 },
        { at: 30 * MIN, cpu: 30, mem: null, disk: 42 },
        { at: h, cpu: null, mem: 60, disk: 41 },
    ];
    assert.deepEqual(bucketed(points, h), [
        { at: 0, cpu: 20, mem: 50, disk: 42 },
        { at: h, cpu: null, mem: 60, disk: 41 },
    ]);
});

// ---- recording, against in-memory tables ----

let metrics: any[];
let resources: any[];
let settings: any[];
let alerts: any[];

const table = (rows: () => any[]) => ({
    all: async () => rows().map((r) => ({ ...r })),
    query: () => {
        let list = rows();
        const q: any = {
            select: () => q,
            orderBy: () => q,
            where: (k: string, a: unknown, b?: unknown) => {
                const [op, v] = b === undefined ? ["=", a] : [a, b];
                list = list.filter((r) => (op === "=" ? r[k] === v : op === ">=" ? r[k] >= (v as number) : r[k] < (v as number)));
                return q;
            },
            get: async () => list.map((r) => ({ ...r })),
            first: async () => (list[0] ? { ...list[0] } : null),
            delete: async () => {
                const gone = new Set(list);
                const keep = rows().filter((r) => !gone.has(r));
                rows().splice(0, rows().length, ...keep);
            },
        };
        return q;
    },
    create: async (v: any) => void rows().push({ id: rows().length + 1, ...v }),
    update: async (id: number, v: any) => void Object.assign(rows().find((r) => r.id === id), v),
    delete: async (id: number) => void rows().splice(rows().findIndex((r) => r.id === id), 1),
});

const SERVER = { id: 7, user_id: 1, team_id: 3, name: "web-1" };
const raise = async (a: any) => (alerts.push(a), "queued" as const);

beforeEach(() => {
    [metrics, resources, settings, alerts] = [[], [], [], []];
    Object.assign(ServerMetric, table(() => metrics));
    Object.assign(ServerResource, table(() => resources));
    Object.assign(AlertSetting, table(() => settings));
});

test("each reading is kept, and a full disk raises one alert per stage with its own key", async () => {
    const t0 = 1_800_000_000_000;
    for (const [i, disk] of [91, 92, 98, 50].entries()) {
        await ResourceMonitor.record(SERVER, output({ disk, cpu: [1000 + i * 250, 9000 + i * 750] }), raise, t0 + i * 5 * MIN);
    }
    assert.equal(metrics.length, 4);
    assert.deepEqual([metrics[0].disk, metrics[0].cpu, metrics[1].cpu, metrics[0].load1], [910, null, 250, 150], "cpu: 25.0% since the reading before");
    assert.deepEqual(
        alerts.map((a) => [a.title, a.event, a.teamId, a.path]),
        [
            ["Disk almost full: web-1", "resource", 3, "/servers/7"],
            ["Disk is full: web-1", "resource", 3, "/servers/7"],
            ["Disk has room again: web-1", "resource", 3, "/servers/7"],
        ],
    );
    assert.deepEqual(new Set(alerts.map((a) => a.key)).size, 3);

    await ResourceMonitor.forget(new Set([8]));
    assert.deepEqual([metrics.length, resources.length], [0, 0], "a deleted server's readings go with it");
});

test("a team that turned these alerts off is told when it turns them on, not when the problem ends", async () => {
    const off = async () => "off" as const;
    const t0 = 1_800_000_000_000;
    await ResourceMonitor.record(SERVER, output({ disk: 95 }), off, t0);
    await ResourceMonitor.record(SERVER, output({ disk: 95 }), off, t0 + 5 * MIN);
    await ResourceMonitor.record(SERVER, output({ disk: 95 }), raise, t0 + 10 * MIN);
    await ResourceMonitor.record(SERVER, output({ disk: 50 }), raise, t0 + 15 * MIN);
    assert.deepEqual(alerts.map((a) => a.title), ["Disk almost full: web-1", "Disk has room again: web-1"]);

    settings.push({ id: 1, team_id: 3, disk_pct: 0, mem_pct: 90, cpu_pct: 90 });
    alerts = [];
    for (let i = 0; i < 4; i++) await ResourceMonitor.record(SERVER, output({ disk: 99 }), raise, t0 + (20 + i * 5) * MIN);
    assert.equal(alerts.length, 0, "the team turned disk alerts off");
});

test("history: every reading of the day, in percent", async () => {
    const now = 1_800_000_000_000;
    await ResourceMonitor.record(SERVER, output({ disk: 41, memFreePct: 25 }), raise, now - 2 * 24 * 60 * MIN);
    await ResourceMonitor.record(SERVER, output({ disk: 42, memFreePct: 25 }), raise, now - 10 * MIN);
    const { points } = await ResourceMonitor.history(7, "24h", now);
    assert.deepEqual(points, [{ at: now - 10 * MIN, cpu: null, mem: 75, disk: 42 }]);
});

test("Reading type stays in step with the parser", () => {
    const r: Reading = parseReading(output())!;
    assert.equal(r.swapTotal, 0);
    assert.equal(r.killed, "");
    assert.equal(parseReading(output({ extra: "@killed [123.4] Out of memory: Killed process 4321 (node) total-vm:1kB" }))!.killed, "node");
});
