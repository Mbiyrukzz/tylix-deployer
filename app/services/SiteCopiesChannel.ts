/**
 * Live updates for a site's Staging and Previews pages, on the Tylix channel
 * server ("sitecopies"), so they no longer poll every few seconds while a
 * copy is made, a preview deploys or one is deleted.
 *
 * Protocol (JSON both ways):
 *   browser -> server  { t: "auth", ticket }   must be the first message
 *   server  -> browser { t: "ready" }           ticket accepted
 *                      { t: "changed" }         something on the page changed: read it again
 *                      { t: "exit", m: "..." }  then the socket closes
 *
 * The channel never sends data, only "read again": the page re-reads through
 * its normal API, which already decides what this person may see (the
 * password and webhook secret only for admins, and so on). So the channel
 * needs no copy of those rules and can't leak anything the API wouldn't.
 *
 * What counts as a change for the watched site W:
 *   - CopyEvents.notify() for W, for a copy of W, or naming W as the live
 *     site (a copy was made, its task moved on, its log grew, a preview was
 *     opened, closed or deleted)
 *   - DeployLog.notify() for W or one of its copies (a preview deploys)
 * Both arrive through the app's store from whichever process did the work.
 * Pings are coalesced to at most one every PING_MS per site.
 *
 * Access: the ticket only names the user and the site. The team is read when
 * the socket opens and again every minute, as in SiteDeployChannel.
 */

import { Site } from "../models/Site.js";
import { CopyEvents } from "./CopyEvents.js";
import { DeployLog } from "./DeployLog.js";
import { TeamService } from "./TeamService.js";
import { teamIdOfRow } from "./TeamScope.js";
import { verifySiteDeployTicket, type SiteDeployTicketPayload } from "./SiteDeployTicket.js";
import type { ChannelHost } from "./Terminal.js";

interface Socket {
    readyState: number;
    OPEN: number;
    send(data: string): void;
    close(code?: number, reason?: string): void;
}

interface Hub {
    siteId: number;
    teamId: number;
    subs: Set<Socket>;
    /** The watched site's copies (and previews), whose deploys count too. */
    related: Set<number>;
    timer: ReturnType<typeof setTimeout> | undefined;
    /** When the planned ping fires (0: none planned). */
    due: number;
    lastPing: number;
    stopped: boolean;
}

interface Session {
    authed: boolean;
    finished: boolean;
    hub: Hub | null;
    userId: number;
    authTimer: ReturnType<typeof setTimeout> | undefined;
    recheckTimer: ReturnType<typeof setInterval> | undefined;
}

const AUTH_MS = 10_000;
const RECHECK_MS = 60_000;
export const PING_MS = 750;
/**
 * Deploys notify on every chunk of output, but these pages only show a
 * deploy's status: those signals ping at most every PING_SLOW_MS.
 */
export const PING_SLOW_MS = 4_000;

const sessions = new WeakMap<Socket, Session>();
const hubs = new Map<number, Hub>();

function send(ws: Socket, message: Record<string, unknown>): void {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
}

/** Tells the hub's browsers to read again: at most every PING_MS, or PING_SLOW_MS for deploy output. */
function ping(hub: Hub, slow = false): void {
    if (hub.stopped) return;
    const at = Math.max(Date.now(), hub.lastPing + (slow ? PING_SLOW_MS : PING_MS));
    if (hub.timer && hub.due <= at) return; // one is planned at least as soon
    if (hub.timer) clearTimeout(hub.timer);
    hub.due = at;
    hub.timer = setTimeout(() => {
        hub.timer = undefined;
        hub.due = 0;
        if (hub.stopped) return;
        hub.lastPing = Date.now();
        const msg = JSON.stringify({ t: "changed" });
        hub.subs.forEach((ws) => {
            if (ws.readyState === ws.OPEN) ws.send(msg);
        });
    }, at - Date.now());
}

async function loadRelated(hub: Hub): Promise<void> {
    const rows = (await Site.query().select("id").where("staging_of", hub.siteId).get()) as unknown as { id: number }[];
    hub.related = new Set(rows.map((r) => Number(r.id)));
}

/** Which hubs a change of `siteId` (with live site `liveId`) concerns. */
export function concerned(hub: Pick<Hub, "siteId" | "related">, siteId: number, liveId: number): boolean {
    return hub.siteId === siteId || hub.siteId === liveId || hub.related.has(siteId);
}

let listening = false;
function listen(): void {
    if (listening) return;
    listening = true;
    CopyEvents.onNotify((siteId, liveId) => {
        for (const hub of hubs.values()) {
            if (!concerned(hub, siteId, liveId)) continue;
            // A new copy of the watched site: follow its deploys from now on.
            if (hub.siteId === liveId && !hub.related.has(siteId)) hub.related.add(siteId);
            ping(hub);
        }
    }).catch((error) => {
        listening = false;
        console.error("[sitecopies] can't receive copy notifications:", error instanceof Error ? error.message : error);
    });
    DeployLog.onNotify((siteId) => {
        for (const hub of hubs.values()) {
            if (hub.siteId === siteId || hub.related.has(siteId)) ping(hub, true);
        }
    }).catch((error) => {
        console.error("[sitecopies] can't receive deploy notifications:", error instanceof Error ? error.message : error);
    });
}

function stopHub(hub: Hub): void {
    hub.stopped = true;
    if (hub.timer) clearTimeout(hub.timer);
    if (hubs.get(hub.siteId) === hub) hubs.delete(hub.siteId);
}

function finish(ws: Socket, s: Session, message: string): void {
    if (s.finished) return;
    s.finished = true;
    if (s.authTimer) clearTimeout(s.authTimer);
    if (s.recheckTimer) clearInterval(s.recheckTimer);
    const hub = s.hub;
    s.hub = null;
    if (hub) {
        hub.subs.delete(ws);
        if (hub.subs.size === 0) stopHub(hub);
    }
    send(ws, { t: "exit", m: message });
    ws.close();
}

async function teamOf(userId: number): Promise<number> {
    const ctx = await TeamService.contextFor(userId);
    return ctx ? Number(ctx.team.id) : 0;
}

async function begin(ws: Socket, s: Session, ticket: SiteDeployTicketPayload): Promise<void> {
    const teamId = await teamOf(ticket.u);
    const site = (await Site.find(ticket.s)) as { id: number; user_id: unknown; team_id?: unknown } | null;
    const siteTeam = site ? await teamIdOfRow(site) : 0;
    if (s.finished) return;
    if (!teamId || !site || siteTeam !== teamId) {
        finish(ws, s, "Site not found.");
        return;
    }

    s.userId = ticket.u;
    s.recheckTimer = setInterval(() => {
        void teamOf(s.userId)
            .then((now) => {
                if (!s.finished && s.hub && now !== s.hub.teamId) finish(ws, s, "You no longer have access to this site.");
            })
            .catch((error) => console.error("[sitecopies] access check failed:", error instanceof Error ? error.message : error));
    }, RECHECK_MS);

    send(ws, { t: "ready" });
    const id = Number(site.id);
    let hub = hubs.get(id);
    if (!hub) {
        hub = { siteId: id, teamId, subs: new Set(), related: new Set(), timer: undefined, due: 0, lastPing: 0, stopped: false };
        hubs.set(id, hub);
        listen();
        await loadRelated(hub).catch((error) => console.error("[sitecopies] couldn't read the copies:", error instanceof Error ? error.message : error));
    }
    if (s.finished) return;
    hub.subs.add(ws);
    s.hub = hub;
}

export function registerSiteCopies(server: ChannelHost): void {
    server.channel("sitecopies", {
        onConnect(ws: Socket) {
            const s: Session = { authed: false, finished: false, hub: null, userId: 0, authTimer: undefined, recheckTimer: undefined };
            s.authTimer = setTimeout(() => finish(ws, s, "Not authenticated in time."), AUTH_MS);
            sessions.set(ws, s);
        },

        onMessage(ws: Socket, data: unknown) {
            const s = sessions.get(ws);
            if (!s || s.finished || s.authed || typeof data !== "object" || data === null) return;
            const message = data as { t?: unknown; ticket?: unknown };
            if (message.t !== "auth" || typeof message.ticket !== "string") return;

            const ticket = verifySiteDeployTicket(message.ticket, "sitecopies");
            if (!ticket) {
                finish(ws, s, "This link expired.");
                return;
            }
            s.authed = true;
            if (s.authTimer) clearTimeout(s.authTimer);
            begin(ws, s, ticket).catch((error) => {
                console.error("[sitecopies] failed to open:", error instanceof Error ? error.message : error);
                finish(ws, s, "Couldn't start live updates.");
            });
        },

        onDisconnect(ws: Socket) {
            const s = sessions.get(ws);
            if (s) finish(ws, s, "Connection closed.");
        },
    });
}
