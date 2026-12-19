/**
 * Whether Flux can log in to a server, as saved on the server's row (status,
 * last_checked_at, last_error). The connection test, the live stats and the
 * monitor all find out, so they all save it here: the latest attempt counts,
 * and a success clears the error an earlier one left.
 */

import { Server } from "../models/Server.js";
import { parseTime } from "./DeployState.js";
import type { SshResult } from "./Ssh.js";

export interface CheckedServer {
    id: number;
    host: string;
    port: number;
    ssh_user: string;
    ssh_key: string;
    status?: unknown;
    last_error?: unknown;
}

const HOST_KEY_ERROR = "Host key verification failed.";

/** Why the login failed, to show to the team, or "" when it worked. */
export function connectionError(r: SshResult): string {
    if (r.code === 0) return "";
    const last = String(r.stderr || r.stdout || "")
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l !== "" && !l.startsWith("Warning: Permanently added"))
        .pop();
    if (r.hostKeyMismatch) return `Couldn't reach the server over SSH. ${HOST_KEY_ERROR}`;
    // ssh exits with 255 when it couldn't connect; any other code comes from the server.
    if (r.code !== 255) return (last ?? "The test command failed.").slice(0, 300);
    return `Couldn't reach the server over SSH. ${last ?? "It didn't answer in time."}`.slice(0, 300);
}

/** Whether the latest login failed because the server showed another key than the pinned one. */
export const isHostKeyError = (lastError: unknown) => String(lastError ?? "").includes(HOST_KEY_ERROR);

/**
 * A time from a text column, for the browser. MySQL hands back what was saved as
 * ISO without its zone ("2026-12-19 17:36:44"), which a browser takes for local time.
 */
export function isoTime(value: unknown): string {
    const at = parseTime(value);
    return Number.isFinite(at) ? new Date(at).toISOString() : "";
}

const REPEAT_MS = 60_000;
const savedAt = new Map<number, number>();

/**
 * Saves the outcome of a login. `status` null leaves the status as it is (one
 * failure isn't an outage yet). The live stats ask every few seconds: with
 * `often`, an unchanged outcome is saved about once a minute.
 */
export async function saveConnection(server: CheckedServer, error: string, status: "online" | "offline" | null, often = false): Promise<void> {
    const id = Number(server.id);
    const now = Date.now();
    const same = (status === null || server.status === status) && String(server.last_error ?? "") === error;
    if (often && same && now - (savedAt.get(id) ?? 0) < REPEAT_MS) return;

    // Not Server.update: the page shows updated_at as when the server was edited. And only
    // if it still is the server that was tried, not one edited or re-keyed in the meantime.
    const adapter = Server.getAdapter() as { updateWhere(table: string, values: object, where: object): Promise<number> };
    await adapter.updateWhere(
        Server.getTable(),
        { last_checked_at: new Date(now).toISOString(), last_error: error, ...(status ? { status } : {}) },
        { id, host: server.host, port: Number(server.port), ssh_user: server.ssh_user, ssh_key: server.ssh_key },
    );
    savedAt.set(id, now);
    server.last_error = error;
    if (status) server.status = status;
}
