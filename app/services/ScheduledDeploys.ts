/**
 * Scheduled deploys: "deploy this site on 1 January 2027 at midnight".
 *
 * A schedule is a row in scheduled_deploys with the time in UTC (the browser
 * turns the date and time the person picked, in their own time zone, into
 * UTC) and the time zone it was picked in, for showing it back.
 *
 * The deploy queue runner (SiteDeployer's tick) calls runDue() every few
 * seconds. A due schedule becomes an ordinary deployment, recorded as the
 * person who scheduled it, with triggered_by "schedule":
 *
 *   - a deployment already queued for the site: the schedule joins it (that
 *     deployment pulls the newest commit when it starts anyway)
 *   - a deployment running: it waits for that one to finish
 *   - the site can't deploy (not ready, no repository, team view only): the
 *     schedule is "skipped" with the reason
 *   - more than GRACE_MS late (Flux wasn't running at the time): "missed",
 *     so a site never deploys hours after the moment someone chose
 *
 * Several deployer processes may run the queue: a schedule is claimed with a
 * conditional update (status must still be "pending"), so only one of them
 * acts on it.
 */

import { Site } from "../models/Site.js";
import { User } from "../models/User.js";
import { Deployment } from "../models/Deployment.js";
import { ScheduledDeploy } from "../models/ScheduledDeploy.js";
import { accessFor } from "./EntitlementService.js";
import { audit } from "./RouteGuard.js";
// MySQL hands timestamps back as "YYYY-MM-DD HH:MM:SS" (UTC): parseTime reads both forms.
import { parseTime } from "./DeployState.js";

/** How late a schedule may still run. Later than this it is marked missed. */
export const GRACE_MS = 6 * 60 * 60 * 1000;
/** How far ahead a deploy can be scheduled. */
const MAX_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;
/** Upcoming schedules a site can have at once. */
const MAX_PENDING = 10;
/** Finished schedules shown under the upcoming ones. */
const RECENT = 5;

export interface ScheduleRow {
    id: number;
    site_id: number;
    team_id: number;
    user_id: number;
    run_at: string;
    time_zone: string | null;
    status: string;
    deployment_id: number | null;
    note: string | null;
    created_at: string;
}

export interface ScheduleSite {
    id: number;
    team_id: number;
    server_id: number;
    domain: string;
    status: string;
    branch: string;
}

export class ScheduleError extends Error {
    constructor(
        public status: number,
        message: string,
    ) {
        super(message);
    }
}

const s = (v: unknown) => (v == null ? "" : String(v));
/** A stored time as an ISO string in UTC ("" when empty). */
export const isoTime = (v: unknown) => {
    const t = parseTime(v);
    return Number.isNaN(t) ? "" : new Date(t).toISOString();
};

function validZone(tz: string): boolean {
    if (!tz || tz.length > 64) return false;
    try {
        new Intl.DateTimeFormat("en", { timeZone: tz });
        return true;
    } catch {
        return false;
    }
}

/** Sets status (and note) only if the row is still pending. True if this call changed it. */
async function claim(id: number, status: string, note = ""): Promise<boolean> {
    const changed = await ScheduledDeploy.updateWhere({ id, status: "pending" }, { status, note });
    return Number(changed) > 0;
}

async function namesOf(ids: number[]): Promise<Map<number, string>> {
    const out = new Map<number, string>();
    for (const id of [...new Set(ids)]) {
        try {
            const u = (await User.find(id)) as { name?: string; email?: string } | null;
            out.set(id, s(u?.name) || s(u?.email) || "Someone");
        } catch {
            out.set(id, "Someone");
        }
    }
    return out;
}

export const ScheduledDeploys = {
    /** Upcoming schedules (soonest first) and the last few finished ones (newest first). */
    async list(siteId: number) {
        const rows = (await ScheduledDeploy.where("site_id", siteId).get()) as unknown as ScheduleRow[];
        const time = (r: ScheduleRow) => parseTime(r.run_at);
        const upcoming = rows.filter((r) => r.status === "pending").sort((a, b) => time(a) - time(b));
        const recent = rows
            .filter((r) => r.status !== "pending")
            .sort((a, b) => time(b) - time(a))
            .slice(0, RECENT);
        const names = await namesOf([...upcoming, ...recent].map((r) => Number(r.user_id)));
        const view = (r: ScheduleRow) => ({
            id: Number(r.id),
            run_at: isoTime(r.run_at),
            time_zone: s(r.time_zone),
            status: r.status,
            note: s(r.note),
            deployment_id: r.deployment_id ? Number(r.deployment_id) : null,
            by: names.get(Number(r.user_id)) ?? "Someone",
        });
        return { upcoming: upcoming.map(view), recent: recent.map(view), grace_hours: GRACE_MS / 3_600_000 };
    },

    async create(site: ScheduleSite, userId: number, runAtInput: unknown, timeZoneInput: unknown): Promise<ScheduleRow> {
        const when = new Date(s(runAtInput));
        if (!s(runAtInput) || Number.isNaN(when.getTime())) {
            throw new ScheduleError(422, "Pick a date and time for the deploy.");
        }
        const now = Date.now();
        if (when.getTime() < now + 60_000) {
            throw new ScheduleError(422, "Pick a time at least a minute from now. To deploy now, use Deploy now.");
        }
        if (when.getTime() > now + MAX_AHEAD_MS) {
            throw new ScheduleError(422, "Deploys can be scheduled up to a year ahead.");
        }
        const tz = s(timeZoneInput).trim();
        const timeZone = validZone(tz) ? tz : "UTC";

        const rows = (await ScheduledDeploy.where("site_id", site.id).get()) as unknown as ScheduleRow[];
        const pending = rows.filter((r) => r.status === "pending");
        if (pending.length >= MAX_PENDING) {
            throw new ScheduleError(422, `This site already has ${MAX_PENDING} scheduled deploys. Cancel one first.`);
        }
        const runAt = when.toISOString();
        if (pending.some((r) => Math.abs(parseTime(r.run_at) - when.getTime()) < 60_000)) {
            throw new ScheduleError(409, "A deploy is already scheduled for that time.");
        }

        const row = (await ScheduledDeploy.create({
            site_id: site.id,
            team_id: Number(site.team_id),
            user_id: userId,
            run_at: runAt,
            time_zone: timeZone,
            status: "pending",
            deployment_id: null,
            note: "",
        })) as unknown as ScheduleRow | null;
        if (!row) throw new ScheduleError(500, "Couldn't save the schedule.");
        return row;
    },

    /** Cancels a pending schedule. False if it isn't pending (any more). */
    async cancel(site: ScheduleSite, id: number): Promise<ScheduleRow | null> {
        const row = (await ScheduledDeploy.find(id)) as ScheduleRow | null;
        if (!row || Number(row.site_id) !== Number(site.id)) return null;
        if (!(await claim(id, "cancelled"))) return null;
        return row;
    },

    /**
     * Turns due schedules into deployments. `deploy` is SiteDeployer's
     * enqueue and `canDeploy` its check (passed in, so this file doesn't
     * import SiteDeployer, which imports this one).
     */
    async runDue(deps: {
        enqueue: (siteId: number, userId: number) => Promise<{ id: number } | null>;
        canDeploy: (site: any) => boolean;
    }): Promise<void> {
        const now = Date.now();
        const pending = (await ScheduledDeploy.where("status", "pending").get()) as unknown as ScheduleRow[];
        const due = pending
            .filter((r) => parseTime(r.run_at) <= now)
            .sort((a, b) => parseTime(a.run_at) - parseTime(b.run_at));

        for (const row of due) {
            try {
                await runOne(row, now, deps);
            } catch (err) {
                console.error(`Scheduled deploys: couldn't run schedule ${row.id}:`, err);
            }
        }
    },
};

async function runOne(
    row: ScheduleRow,
    now: number,
    deps: { enqueue: (siteId: number, userId: number) => Promise<{ id: number } | null>; canDeploy: (site: any) => boolean },
): Promise<void> {
    const site = (await Site.find(row.site_id)) as (ScheduleSite & Record<string, unknown>) | null;
    const at = new Date(parseTime(row.run_at));
    const runAt = at.toISOString();
    const log = (level: "info" | "warning" | "success", event: string, message: string, meta: Record<string, unknown> = {}) =>
        audit({
            userId: Number(row.user_id),
            teamId: Number(row.team_id),
            serverId: site ? Number(site.server_id) : undefined,
            event,
            level,
            message,
            meta: { site_id: row.site_id, schedule_id: row.id, run_at: runAt, ...meta },
        });

    if (!site) {
        await claim(row.id, "skipped", "The site no longer exists.");
        return;
    }

    const late = now - at.getTime();
    if (late > GRACE_MS) {
        const note = `Flux wasn't running when this was due, and it is more than ${GRACE_MS / 3_600_000} hours late, so it didn't deploy. Schedule it again or deploy now.`;
        if (await claim(row.id, "missed", note)) {
            await log("warning", "site.scheduled_deploy_missed", `The deploy of ${site.domain} scheduled for ${runAt} was missed.`);
        }
        return;
    }

    const skip = async (reason: string) => {
        if (await claim(row.id, "skipped", reason)) {
            await log("warning", "site.scheduled_deploy_skipped", `The scheduled deploy of ${site.domain} didn't run: ${reason}`);
        }
    };
    if (s(site.status) !== "ready") return skip("The site wasn't ready.");
    if (!deps.canDeploy(site)) return skip("The site has no repository to deploy from.");
    if (site.team_id && (await accessFor(Number(site.team_id))).locked) {
        return skip("The team was view only until the subscription is paid.");
    }

    const live = (await Deployment.where("site_id", site.id).get()) as unknown as { id: number; status: string }[];
    const queued = live.find((d) => d.status === "queued");
    if (queued) {
        if (await claim(row.id, "done", "Joined the deployment that was already queued.")) {
            await ScheduledDeploy.update(row.id, { deployment_id: Number(queued.id) });
        }
        return;
    }
    // A deploy is running: wait for it (this runs again in a few seconds).
    if (live.some((d) => d.status === "deploying")) return;

    if (!(await claim(row.id, "done"))) return; // another process took it
    const deployment = await deps.enqueue(site.id, Number(row.user_id));
    if (!deployment) {
        await ScheduledDeploy.update(row.id, { status: "skipped", note: "Couldn't queue the deployment." });
        return;
    }
    await ScheduledDeploy.update(row.id, { deployment_id: Number(deployment.id) });
    await log("info", "site.scheduled_deploy_started", `The deploy of ${site.domain} scheduled for ${runAt} started.`, {
        deployment_id: deployment.id,
    });
}
