/**
 * Finds servers that Flux can no longer log in to, for Alerts.
 *
 * Alerts calls check() about once a minute, in the one process that holds its
 * lease. Each server gets one login every OK_MS. One that stopped answering is
 * tried every RETRY_MS until it is clear that it is down (AlertRules.nextHealth:
 * several failures in a row, over several minutes), so a reboot or a network
 * blip stays quiet. The team gets one alert per outage and one when it is over.
 *
 *   - It tries a real login, not only the port: a server that refuses Flux's
 *     key can't be deployed to, and its backups can't be checked either.
 *     Refused logins are not tried faster, so fail2ban has no reason to ban Flux.
 *   - When no server answers, Flux's own connection is checked first. If that
 *     is what's down, nothing is counted. That check only has a say once it has
 *     worked: a firewall around Flux may block it for good.
 *   - A server Flux never logged in to isn't watched: whoever is adding it is
 *     looking at the error already.
 *   - servers.status, last_checked_at and last_error follow along, so the server
 *     pages are right without anyone opening the server.
 *   - The login also reads disk, memory and CPU (ResourceRules.METRICS_SCRIPT),
 *     for the history and alerts of ResourceMonitor. That script always exits 0,
 *     so it can't make a server look down.
 */

import { connect } from "node:net";
import { Server } from "../models/Server.js";
import { ServerHealth, type ServerHealthAttributes } from "../models/ServerHealth.js";
import { failureOf, nextHealth, serverBackText, serverDownText, HEALTHY, type AlertEvent, type Failure, type Health } from "./AlertRules.js";
import { METRICS_SCRIPT } from "./ResourceRules.js";
import { ResourceMonitor } from "./ResourceMonitor.js";
import { connectionError, saveConnection } from "./ServerConnection.js";
import { serverTarget } from "./Shell.js";
import { sshExec } from "./Ssh.js";
import { teamIdOfRow } from "./TeamScope.js";

const OK_MS = 5 * 60_000;
const RETRY_MS = 60_000;
/** After this long down, trying every minute no longer tells anyone anything sooner. */
const RETRY_FOR_MS = 15 * 60_000;
const LOGIN_TIMEOUT_MS = 20_000;
const CHECK_AT_ONCE = 10;

interface ServerRow {
    id: number;
    user_id: number;
    team_id: number | null;
    name: string;
    host: string;
    port: number;
    ssh_user: string;
    ssh_key: string;
    status: string;
}

interface Attempt {
    server: ServerRow;
    /** Null when the login worked. */
    failure: Failure | null;
    error: string;
    /** What the login printed: the disk, memory and CPU reading. */
    output: string;
}

export type Raise = (a: {
    teamId: number;
    event: AlertEvent;
    subject: string;
    key: string;
    title: string;
    message: string;
    path: string;
}) => Promise<"queued" | "exists" | "off">;

const addressOf = (x: ServerRow) => `${x.ssh_user}@${x.host}:${Number(x.port)}`;
const nextAt = new Map<number, number>();
/** Whether fluxIsOnline has ever said yes here. */
let onlineCheckWorks = false;

function reaches(host: string, port: number): Promise<boolean> {
    return new Promise((resolve) => {
        const socket = connect({ host, port });
        const end = (ok: boolean) => {
            socket.destroy();
            resolve(ok);
        };
        socket.setTimeout(5_000, () => end(false));
        socket.once("connect", () => end(true));
        socket.once("error", () => end(false));
    });
}

/** Whether Flux itself is online: its mail server or a public DNS resolver answers. */
async function fluxIsOnline(): Promise<boolean> {
    const places: [string, number][] = [["1.1.1.1", 443], ["8.8.8.8", 443]];
    if (process.env.MAIL_HOST) places.unshift([process.env.MAIL_HOST, Number(process.env.MAIL_PORT) || 587]);
    return (await Promise.all(places.map(([host, port]) => reaches(host, port)))).includes(true);
}

/** Tries to log in. Throws when the attempt says nothing about the server. */
async function login(server: ServerRow): Promise<Attempt> {
    const r = await sshExec(serverTarget(server), METRICS_SCRIPT, LOGIN_TIMEOUT_MS);
    return {
        server,
        failure: r.code === 0 ? null : failureOf(r.stderr, Boolean(r.hostKeyMismatch)),
        error: connectionError(r),
        output: r.code === 0 ? r.stdout : "",
    };
}

export async function inParallel<T>(items: T[], atOnce: number, fn: (item: T) => Promise<void>): Promise<void> {
    const work = items[Symbol.iterator]();
    await Promise.all(
        Array.from({ length: atOnce }, async () => {
            for (const item of work) await fn(item);
        }),
    );
}

export const ServerMonitor = {
    /** Replaced in tests. */
    fluxIsOnline,

    /** Checks every server that is due. Never throws for one server's sake. */
    async check(raise: Raise, now = Date.now()): Promise<void> {
        const servers = (await Server.all()) as unknown as ServerRow[];
        const ids = new Set(servers.map((x) => Number(x.id)));
        for (const id of nextAt.keys()) if (!ids.has(id)) nextAt.delete(id);

        if (!onlineCheckWorks) onlineCheckWorks = await ServerMonitor.fluxIsOnline();

        const due = servers.filter((x) => now >= (nextAt.get(Number(x.id)) ?? 0));
        if (due.length === 0) return;

        const results: Attempt[] = [];
        await inParallel(due, CHECK_AT_ONCE, async (server) => {
            nextAt.set(Number(server.id), now + OK_MS);
            try {
                results.push(await login(server));
            } catch (error) {
                // Our side: the saved key can't be read, or no temp files can be made.
                console.warn(`[monitor] couldn't check server ${server.id}:`, error instanceof Error ? error.message : error);
            }
        });

        const anyAnswer = results.some((r) => r.failure !== "network");
        if (results.length > 0 && !anyAnswer && onlineCheckWorks && !(await ServerMonitor.fluxIsOnline())) {
            console.warn("[monitor] Flux itself seems to be offline; no server was judged.");
            for (const r of results) nextAt.set(Number(r.server.id), now + RETRY_MS);
            return;
        }

        const rows = (await ServerHealth.all()) as unknown as ServerHealthAttributes[];
        for (const r of rows) if (!ids.has(Number(r.server_id))) await ServerHealth.delete(r.id);
        await ResourceMonitor.forget(ids);
        const health = new Map(rows.map((r) => [Number(r.server_id), r]));
        for (const r of results) {
            try {
                const counted = await ServerMonitor.judge(r, health.get(Number(r.server.id)) ?? null, raise, now);
                if (counted && !r.failure) await ResourceMonitor.record(r.server, r.output, raise, now);
            } catch (error) {
                console.error(`[monitor] server ${r.server.id}:`, error instanceof Error ? error.message : error);
            }
        }
    },

    /** Counts one attempt. False when it says nothing about the server as it is now. */
    async judge({ server: tried, failure, error }: Attempt, row: ServerHealthAttributes | null, raise: Raise, now: number): Promise<boolean> {
        const id = Number(tried.id);
        // It may have been edited or removed while the login was under way.
        const server = (await Server.find(id)) as unknown as ServerRow | null;
        if (!server || addressOf(server) !== addressOf(tried) || server.ssh_key !== tried.ssh_key) return false;

        const address = addressOf(server);
        const known = row && row.address === address ? row : null;
        const save = async (h: Health) => {
            const data = { address, down_since: h.downSince, failed_at: h.failedAt, failures: h.failures, alerted: h.alerted ? 1 : 0 };
            if (row) await ServerHealth.update(row.id, data);
            else await ServerHealth.create({ server_id: id, ...data });
        };

        if (!known) {
            // New here, or at a new address: watched from its first login on.
            if (!failure) {
                await save(HEALTHY);
            } else if (row) {
                await ServerHealth.delete(row.id);
            }
            await saveConnection(server, error, failure ? null : "online");
            return true;
        }

        const before: Health = {
            downSince: Number(known.down_since),
            failedAt: Number(known.failed_at),
            failures: Number(known.failures),
            alerted: Number(known.alerted) === 1,
        };
        const { health, down, back } = nextHealth(before, failure === null, now);
        const alert = { teamId: await teamIdOfRow(server), event: "server" as const, subject: `server:${id}`, path: `/servers/${id}` };

        if (down && !health.alerted && failure) {
            const key = `server:${id}:${health.downSince}`;
            // "off": the team doesn't want these now. If that changes during the outage, it is told then.
            health.alerted = (await raise({ ...alert, key, ...serverDownText(server.name, address, failure, health.downSince) })) !== "off";
        }
        if (back) {
            await raise({ ...alert, key: `server:${id}:${before.downSince}:back`, ...serverBackText(server.name, now - before.downSince) });
        }
        if (failure || before.failures > 0) await save(health);

        await saveConnection(server, error, failure ? (down ? "offline" : null) : "online");
        if (failure === "network" && now - health.downSince < RETRY_FOR_MS) nextAt.set(id, now + RETRY_MS);
        return true;
    },
};
