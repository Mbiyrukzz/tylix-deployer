/**
 * Live deployments of one site on the Tylix channel server ("sitedeploy").
 * The Deployment tab and the site overview use it, so a deploy started by a
 * push (auto deploy), by a teammate or from another tab shows up at once,
 * with its log streaming in.
 *
 * Protocol (JSON both ways):
 *   browser -> server  { t: "auth", ticket }       must be the first message
 *   server  -> browser { t: "ready", log: bool }   ticket accepted; log says whether
 *                                                  this viewer gets the log (admins)
 *                      { t: "state", d: {...} }    DeployState, sent when it changes
 *                      { t: "log", d: "..." }      the whole log (admins only)
 *                      { t: "log+", d: "..." }     lines appended to it (admins only)
 *                      { t: "exit", m: "..." }     then the socket closes
 *
 * Deployments run in another process (the deploy worker). It notifies every
 * process through the app's store (DeployLog.notify) whenever a deploy is
 * queued, prints output or ends, and the watched site is read again at once.
 * A slow poll (every few seconds while a deploy is active, less often when
 * idle) backs that up, in case a message is lost. Reads take only the columns
 * the state needs, and while a deploy runs only the log chunks that are new
 * (DeployLog.after). One reader runs per site however many browsers watch
 * it, and it stops with the last viewer.
 *
 * Access: the ticket only names the user and the site. The team and role are
 * read from the database when the socket opens and again every minute, so
 * someone removed from the team, or no longer an admin, stops getting
 * updates (or the log) without reloading.
 */

import { Site } from "../models/Site.js";
import { DeployLog, clipLog } from "./DeployLog.js";
import { TeamService } from "./TeamService.js";
import { teamIdOfRow } from "./TeamScope.js";
import { deployStateOf, type DeploySiteLike } from "./DeployState.js";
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
    timer: ReturnType<typeof setTimeout> | undefined;
    stopped: boolean;
    /** Last "state" message sent, as JSON. */
    state: string | null;
    /** Log as last sent to admins; null until the first read. */
    log: string | null;
    /** The running deployment whose chunks `log` follows (0: the site row's log), and the last chunk read. */
    logDep: number;
    logSeq: number;
    /** A read is under way; `dirty` asks for another one right after it. */
    running: boolean;
    dirty: boolean;
}

interface Session {
    authed: boolean;
    finished: boolean;
    hub: Hub | null;
    userId: number;
    admin: boolean;
    authTimer: ReturnType<typeof setTimeout> | undefined;
    recheckTimer: ReturnType<typeof setInterval> | undefined;
}

const AUTH_MS = 10_000;
// Backup polls: a notification normally triggers the read straight away.
const ACTIVE_POLL_MS = 3_000;
const IDLE_POLL_MS = 15_000;
const RECHECK_MS = 60_000;

const sessions = new WeakMap<Socket, Session>();
const hubs = new Map<number, Hub>();

function send(ws: Socket, message: Record<string, unknown> | string): void {
    if (ws.readyState === ws.OPEN) ws.send(typeof message === "string" ? message : JSON.stringify(message));
}

function stopHub(hub: Hub): void {
    hub.stopped = true;
    if (hub.timer) clearTimeout(hub.timer);
    if (hubs.get(hub.siteId) === hub) hubs.delete(hub.siteId);
}

function endHub(hub: Hub, message: string): void {
    const subs = [...hub.subs];
    stopHub(hub);
    subs.forEach((ws) => {
        const s = sessions.get(ws);
        if (s) finish(ws, s, message);
    });
}

function isAdmin(ws: Socket): boolean {
    return sessions.get(ws)?.admin === true;
}

/** The columns the deploy state needs: never the log, the environment or the script. */
const STATE_COLUMNS = ["id", "deploy_status", "deployed_at", "auto_deploy_last_at"];

function hasAdmin(hub: Hub): boolean {
    for (const ws of hub.subs) if (isAdmin(ws)) return true;
    return false;
}

/** Sends the log to admins: the new part when it only grew, else the whole text. */
function sendLog(hub: Hub, log: string): void {
    if (log === hub.log) return;
    const prev = hub.log;
    hub.log = log;
    const msg =
        prev !== null && prev !== "" && log.startsWith(prev)
            ? JSON.stringify({ t: "log+", d: log.slice(prev.length) })
            : JSON.stringify({ t: "log", d: log });
    hub.subs.forEach((ws) => {
        if (isAdmin(ws)) send(ws, msg);
    });
}

/** Brings admins' log up to date: new chunks while a deploy runs, the site row's log otherwise. */
async function syncLog(hub: Hub, runningId: number, stateChanged: boolean): Promise<void> {
    if (runningId) {
        if (hub.logDep === runningId && hub.log !== null) {
            const next = await DeployLog.after(runningId, hub.logSeq);
            if (!next.gap) {
                if (next.text) {
                    hub.logSeq = next.seq;
                    const msg = JSON.stringify({ t: "log+", d: next.text });
                    hub.log = clipLog(hub.log + next.text);
                    hub.subs.forEach((ws) => {
                        if (isAdmin(ws)) send(ws, msg);
                    });
                }
                return;
            }
        }
        const live = await DeployLog.live(runningId);
        if (live.found) {
            hub.logDep = runningId;
            hub.logSeq = live.seq;
            sendLog(hub, live.text);
            return;
        }
        // No output yet: the site row's log (emptied when the deploy was queued).
    }

    const wasFollowing = hub.logDep !== 0;
    hub.logDep = 0;
    hub.logSeq = 0;
    if (hub.log !== null && !stateChanged && !wasFollowing) return;

    const row = (await Site.query().select("deploy_log").where("id", hub.siteId).first()) as { deploy_log?: unknown } | null;
    if (!hub.stopped) sendLog(hub, String(row?.deploy_log ?? ""));
}

function schedule(hub: Hub, ms: number): void {
    if (hub.stopped) return;
    if (hub.timer) clearTimeout(hub.timer);
    hub.timer = setTimeout(() => void tick(hub), ms);
}

/** Reads now (or right after the read under way). */
function poke(hub: Hub): void {
    if (hub.stopped) return;
    if (hub.running) {
        hub.dirty = true;
        return;
    }
    schedule(hub, 0);
}

async function tick(hub: Hub): Promise<void> {
    if (hub.stopped) return;
    if (hub.running) {
        hub.dirty = true;
        return;
    }
    hub.running = true;
    hub.dirty = false;
    let active = false;

    try {
        const site = (await Site.query().select(STATE_COLUMNS).where("id", hub.siteId).first()) as DeploySiteLike | null;
        if (hub.stopped) return;

        if (!site) {
            endHub(hub, "Site not found.");
            return;
        }

        const state = await deployStateOf(site);
        if (hub.stopped) return;
        active = state.deploy_status === "queued" || state.deploy_status === "deploying" || state.active !== null;

        const stateMsg = JSON.stringify({ t: "state", d: state });
        const stateChanged = stateMsg !== hub.state;
        if (stateChanged) {
            hub.state = stateMsg;
            hub.subs.forEach((ws) => send(ws, stateMsg));
        }

        // Only admins get the log. With none watching, forget it, so the
        // next admin to join gets it whole.
        if (hasAdmin(hub)) {
            const runningId = state.active?.status === "deploying" ? Number(state.active.id) : 0;
            await syncLog(hub, runningId, stateChanged);
        } else {
            hub.log = null;
            hub.logDep = 0;
            hub.logSeq = 0;
        }
    } catch (error) {
        console.error("[sitedeploy] read failed:", error instanceof Error ? error.message : error);
    } finally {
        hub.running = false;
    }

    if (hub.stopped) return;
    schedule(hub, hub.dirty ? 0 : active ? ACTIVE_POLL_MS : IDLE_POLL_MS);
}

/**
 * Listens for DeployLog.notify() once per process, on first use: the
 * channel worker opens the app's store after it registers channels.
 */
let listening: Promise<unknown> | null = null;
function listen(): void {
    listening ??= DeployLog.onNotify((siteId) => {
        const hub = hubs.get(siteId);
        if (hub) poke(hub);
    }).catch((error) => {
        listening = null;
        console.error("[sitedeploy] can't receive deploy notifications, polling only:", error instanceof Error ? error.message : error);
    });
}

/** The latest reading, straight away, for someone who just joined (or just became an admin). */
function catchUp(ws: Socket, hub: Hub, withLog: boolean): void {
    if (hub.state) send(ws, hub.state);
    if (!withLog) return;
    if (hub.log !== null) send(ws, { t: "log", d: hub.log });
    else poke(hub); // nobody had the log: read it now
}

function subscribe(ws: Socket, s: Session, siteId: number, teamId: number): void {
    const existing = hubs.get(siteId);

    if (!existing) {
        const hub: Hub = {
            siteId,
            teamId,
            subs: new Set([ws]),
            timer: undefined,
            stopped: false,
            state: null,
            log: null,
            logDep: 0,
            logSeq: 0,
            running: false,
            dirty: false,
        };
        hubs.set(siteId, hub);
        s.hub = hub;
        listen();
        void tick(hub);
        return;
    }

    existing.subs.add(ws);
    s.hub = existing;
    catchUp(ws, existing, s.admin);
}

function unsubscribe(ws: Socket, s: Session): void {
    const hub = s.hub;
    if (!hub) return;
    s.hub = null;
    hub.subs.delete(ws);
    if (hub.subs.size === 0) stopHub(hub);
}

function finish(ws: Socket, s: Session, message: string): void {
    if (s.finished) return;
    s.finished = true;

    if (s.authTimer) clearTimeout(s.authTimer);
    if (s.recheckTimer) clearInterval(s.recheckTimer);
    unsubscribe(ws, s);

    send(ws, { t: "exit", m: message });
    ws.close();
}

/** The user's current team and whether they are an admin there; null when they have none. */
async function accessOf(userId: number): Promise<{ teamId: number; admin: boolean } | null> {
    const ctx = await TeamService.contextFor(userId);
    if (!ctx) return null;
    return { teamId: Number(ctx.team.id), admin: TeamService.can(ctx.role, "admin") };
}

async function recheck(ws: Socket, s: Session): Promise<void> {
    const hub = s.hub;
    if (s.finished || !hub) return;

    const access = await accessOf(s.userId);
    if (s.finished || s.hub !== hub) return;

    if (!access || access.teamId !== hub.teamId) {
        finish(ws, s, "You no longer have access to this site.");
        return;
    }

    const wasAdmin = s.admin;
    s.admin = access.admin;
    if (s.admin !== wasAdmin) {
        send(ws, { t: "ready", log: s.admin });
        if (s.admin) catchUp(ws, hub, true);
    }
}

async function begin(ws: Socket, s: Session, ticket: SiteDeployTicketPayload): Promise<void> {
    const access = await accessOf(ticket.u);
    const site = (await Site.find(ticket.s)) as (DeploySiteLike & { user_id: unknown; team_id?: unknown }) | null;
    if (s.finished) return;

    const siteTeam = site ? await teamIdOfRow(site) : 0;
    if (s.finished) return;

    if (!access || !site || !siteTeam || siteTeam !== access.teamId) {
        finish(ws, s, "Site not found.");
        return;
    }

    s.userId = ticket.u;
    s.admin = access.admin;
    s.recheckTimer = setInterval(() => {
        recheck(ws, s).catch((error) => {
            console.error("[sitedeploy] access check failed:", error instanceof Error ? error.message : error);
        });
    }, RECHECK_MS);

    send(ws, { t: "ready", log: s.admin });
    subscribe(ws, s, Number(site.id), siteTeam);
}

export function registerSiteDeploy(server: ChannelHost): void {
    server.channel("sitedeploy", {
        onConnect(ws: Socket) {
            const s: Session = {
                authed: false,
                finished: false,
                hub: null,
                userId: 0,
                admin: false,
                authTimer: undefined,
                recheckTimer: undefined,
            };
            s.authTimer = setTimeout(() => finish(ws, s, "Not authenticated in time."), AUTH_MS);
            sessions.set(ws, s);
        },

        onMessage(ws: Socket, data: unknown) {
            const s = sessions.get(ws);
            if (!s || s.finished || s.authed || typeof data !== "object" || data === null) return;

            const message = data as { t?: unknown; ticket?: unknown };
            if (message.t !== "auth" || typeof message.ticket !== "string") return;

            const ticket = verifySiteDeployTicket(message.ticket);
            if (!ticket) {
                finish(ws, s, "This link expired.");
                return;
            }

            s.authed = true;
            if (s.authTimer) clearTimeout(s.authTimer);

            begin(ws, s, ticket).catch((error) => {
                console.error("[sitedeploy] failed to open:", error instanceof Error ? error.message : error);
                finish(ws, s, "Couldn't start live updates.");
            });
        },

        onDisconnect(ws: Socket) {
            const s = sessions.get(ws);
            if (s) finish(ws, s, "Connection closed.");
        },
    });
}
