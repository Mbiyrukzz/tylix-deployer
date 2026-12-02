/**
 * A site's deployment state, as the Deployment tab and the site overview
 * show it. One definition for GET /api/sites/:id/deployment and the live
 * "sitedeploy" channel, so both always say the same thing.
 *
 * This file must not import SiteDeployer: importing that starts the deploy
 * runner, and the channel process must never run deployments.
 */

import { Deployment } from "../models/Deployment.js";

const s = (value: unknown) => String(value ?? "");

/** Parses an ISO string, a Date, or MySQL's "YYYY-MM-DD HH:MM:SS" (read as UTC). NaN when empty. */
export function parseTime(value: unknown): number {
    if (value instanceof Date) return value.getTime();
    const text = s(value).trim();
    if (!text) return NaN;
    const plain = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text);
    return new Date(plain ? text.replace(" ", "T") + "Z" : text).getTime();
}

interface DeploymentLike {
    id: number;
    status: string;
    cancel_requested?: unknown;
    triggered_by?: unknown;
    branch?: unknown;
    commit_sha?: unknown;
    commit_message?: unknown;
    queued_at?: unknown;
    started_at?: unknown;
    finished_at?: unknown;
    heartbeat_at?: unknown;
    [key: string]: unknown;
}

export interface DeploySiteLike {
    id: number;
    deploy_status?: unknown;
    deploy_log?: unknown;
    deployed_at?: unknown;
    auto_deploy_last_at?: unknown;
    [key: string]: unknown;
}

/** The queued or running deployment. */
export interface ActiveDeploy {
    id: number;
    status: string;
    cancelling: boolean;
    position: number;
    queued_at: string;
    started_at: string;
}

/** The newest deployment, whatever its status (no log, no user). */
export interface LatestDeploy {
    id: number;
    status: string;
    triggered_by: string;
    branch: string;
    commit: string;
    commit_message: string;
    queued_at: string;
    started_at: string;
    finished_at: string;
}

export interface DeployState {
    deploy_status: string;
    deployed_at: string;
    /** How long a running deploy has been silent. */
    idle_seconds: number;
    /** How long a queued deploy has waited. */
    queued_seconds: number;
    active: ActiveDeploy | null;
    latest: LatestDeploy | null;
    /** Last push the auto deploy webhook accepted. */
    last_push_at: string;
}

/** Queued deployments across all sites, oldest first (the runner takes them in this order). */
export async function queuedAll(): Promise<DeploymentLike[]> {
    const rows = (await Deployment.where("status", "queued").get()) as unknown as DeploymentLike[];
    return rows.sort((a, b) => Number(a.id) - Number(b.id));
}

const secondsSince = (value: unknown): number => {
    const at = parseTime(value);
    return Number.isFinite(at) ? Math.max(0, Math.round((Date.now() - at) / 1000)) : 0;
};

/** Everything about a site's deployments except the log (which only admins may read). */
export async function deployStateOf(site: DeploySiteLike): Promise<DeployState> {
    const newest = (await Deployment.where("site_id", site.id).orderBy("id", "DESC").limit(1).get()) as unknown as DeploymentLike[];
    const latest = newest[0] ?? null;
    const live = latest && (latest.status === "queued" || latest.status === "deploying") ? latest : null;

    let position = 0;
    if (live && live.status === "queued") {
        const queue = await queuedAll();
        position = queue.findIndex((d) => Number(d.id) === Number(live.id)) + 1;
    }

    return {
        deploy_status: s(site.deploy_status) || "idle",
        deployed_at: s(site.deployed_at),
        idle_seconds: live && live.status === "deploying" ? secondsSince(live.heartbeat_at || live.started_at) : 0,
        queued_seconds: live && live.status === "queued" ? secondsSince(live.queued_at) : 0,
        active: live
            ? {
                  id: Number(live.id),
                  status: live.status,
                  cancelling: Number(live.cancel_requested) === 1,
                  position,
                  queued_at: s(live.queued_at),
                  started_at: s(live.started_at),
              }
            : null,
        latest: latest
            ? {
                  id: Number(latest.id),
                  status: latest.status,
                  triggered_by: s(latest.triggered_by),
                  branch: s(latest.branch),
                  commit: s(latest.commit_sha),
                  commit_message: s(latest.commit_message),
                  queued_at: s(latest.queued_at),
                  started_at: s(latest.started_at),
                  finished_at: s(latest.finished_at),
              }
            : null,
        last_push_at: s(site.auto_deploy_last_at),
    };
}
