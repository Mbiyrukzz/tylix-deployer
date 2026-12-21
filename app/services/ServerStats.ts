/**
 * Reads CPU, memory, disk, load and uptime from a server over one SSH
 * connection. CPU is measured over one second (two /proc/stat samples), so a
 * call takes about two seconds. Shared by GET /api/servers/:id/stats and the
 * "serverstats" channel.
 */

import { connectionError, saveConnection } from "./ServerConnection.js";
import { sshExec } from "./Ssh.js";
import { serverTarget } from "./Shell.js";

export interface StatsServer {
    id: number;
    user_id: number;
    team_id: number | null;
    host: string;
    port: number;
    ssh_user: string;
    ssh_key: string;
    ssh_host_key?: string | null;
    status: string;
}

export interface Stats {
    cpu_pct: number;
    mem_used: number;
    mem_total: number;
    mem_pct: number;
    disk_used: number;
    disk_total: number;
    /** What non-root users can still write (less than total - used: ext4 keeps some for root). */
    disk_free: number;
    /** As df shows it, used / (used + free): 100 is full for apps. */
    disk_pct: number;
    load: number[];
    uptime: number;
    cpus: number;
}

export type StatsResult = { ok: true; stats: Stats } | { ok: false; error: string };

const COMMAND = [
    "head -n1 /proc/stat",
    "sleep 1",
    "head -n1 /proc/stat",
    "echo cpus=$(nproc 2>/dev/null || echo 0)",
    "grep -E '^(MemTotal|MemAvailable):' /proc/meminfo",
    "df -B1 / | tail -n1",
    "cat /proc/loadavg",
    "cat /proc/uptime",
].join("; ");

function readCpu(line: string): { total: number; idle: number } {
    const n = line.trim().split(/\s+/).slice(1, 9).map(Number);
    return {
        total: n.reduce((sum, v) => sum + (Number.isFinite(v) ? v : 0), 0),
        idle: (n[3] || 0) + (n[4] || 0),
    };
}

function parseStats(stdout: string): Stats {
    const lines = stdout.split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length < 8) throw new Error("Unexpected output from the server.");

    const a = readCpu(lines[0]);
    const b = readCpu(lines[1]);
    const totalDelta = b.total - a.total;
    const idleDelta = b.idle - a.idle;
    const cpu = totalDelta > 0 ? Math.max(0, Math.min(100, (1 - idleDelta / totalDelta) * 100)) : 0;

    const kb = (label: string) => {
        const m = lines.find((l) => l.startsWith(label + ":"))?.match(/(\d+)/);
        return m ? Number(m[1]) * 1024 : 0;
    };
    const memTotal = kb("MemTotal");
    const memAvail = kb("MemAvailable");
    const memUsed = Math.max(0, memTotal - memAvail);

    const df = lines[lines.length - 3].split(/\s+/);
    const diskTotal = Number(df[1]) || 0;
    const diskUsed = Number(df[2]) || 0;
    const diskFree = Number(df[3]) || 0;

    const load = lines[lines.length - 2].split(/\s+/).slice(0, 3).map(Number);
    const uptime = Number(lines[lines.length - 1].split(/\s+/)[0]) || 0;
    const cpus = Number(lines.find((l) => l.startsWith("cpus="))?.slice(5)) || 0;

    return {
        cpu_pct: Math.round(cpu * 10) / 10,
        mem_used: memUsed,
        mem_total: memTotal,
        mem_pct: memTotal > 0 ? Math.round((memUsed / memTotal) * 1000) / 10 : 0,
        disk_used: diskUsed,
        disk_total: diskTotal,
        disk_free: diskFree,
        disk_pct: diskUsed + diskFree > 0 ? Math.round((diskUsed / (diskUsed + diskFree)) * 1000) / 10 : 0,
        load,
        uptime,
        cpus,
    };
}

async function readFresh(server: StatsServer): Promise<StatsResult> {
    // serverTarget: the pinned host key is checked, and the reading shares the
    // server's pooled SSH connection with every other command.
    const result = await sshExec(serverTarget(server), COMMAND, 20_000);

    if (result.code !== 0) {
        await saveConnection(server, connectionError(result), "offline", true);
        return { ok: false, error: "Couldn't reach the server over SSH." };
    }

    await saveConnection(server, "", "online", true);
    try {
        const stats = parseStats(result.stdout);
        return { ok: true, stats };
    } catch {
        return { ok: false, error: "The server answered, but the stats couldn't be read." };
    }
}

// A reading takes about two seconds. Callers that ask for the same server while
// one is under way, or within REUSE_MS after it, share it: the live channel,
// the Servers page and every open tab cost one SSH command between them.
const REUSE_MS = 2_500;
const readings = new Map<number, { at: number; result: Promise<StatsResult> }>();

/** CPU, memory, disk, load and uptime, shared with other callers asking at the same time. */
export function readStats(server: StatsServer): Promise<StatsResult> {
    const id = Number(server.id);
    const hit = readings.get(id);
    if (hit && (hit.at === 0 || Date.now() - hit.at < REUSE_MS)) return hit.result;

    const entry = { at: 0, result: Promise.resolve<StatsResult>({ ok: false, error: "" }) };
    entry.result = readFresh(server)
        .catch((): StatsResult => ({ ok: false, error: "Couldn't load stats." }))
        .finally(() => {
            entry.at = Date.now();
            setTimeout(() => {
                if (readings.get(id) === entry) readings.delete(id);
            }, REUSE_MS).unref?.();
        });
    readings.set(id, entry);
    return entry.result;
}
