/**
 * Zero-downtime deploys for a site (how they work: app/services/ZeroDowntime.ts).
 *
 * GET    /api/sites/:id/zero-downtime            any member: on or off, settings, live release,
 *                                                what a rollback would go back to
 * POST   /api/sites/:id/zero-downtime            admin: turn on (prepares nginx on the server)
 * DELETE /api/sites/:id/zero-downtime            admin: turn off (moves the app back to its
 *                                                classic service, without downtime)
 * PUT    /api/sites/:id/zero-downtime            admin: { health_path, drain_seconds, shared_paths }
 * POST   /api/sites/:id/zero-downtime/rollback   admin: queue a switch back to the previous release
 *
 * Team-scoped (another team's site answers 404). Turning on, saving settings
 * and rolling back are refused while the team is view only; turning off never
 * is. Changes are rate limited per user and written to the server log.
 */

import type { Router } from "@tylix/core";
import { Site } from "../models/Site.js";
import { Deployment } from "../models/Deployment.js";
import { createGuard, audit } from "../services/RouteGuard.js";
import { requireTeam, requireRole, hasRole } from "../services/TeamScope.js";
import { requireActive } from "../services/EntitlementService.js";
import { SiteDeployer } from "../services/SiteDeployer.js";
import { ZeroDowntime, ZeroDowntimeError, isZeroDowntime, type ZdSite } from "../services/ZeroDowntime.js";

type Handler = Parameters<Router["post"]>[1];

const guard = createGuard({ max: 30, windowMs: 15 * 60_000, scope: "user", what: "zero-downtime changes" });

/** One change per site at a time (turning on and off both rewrite nginx files). */
const busy = new Set<number>();

async function findOwned(req: any, res: any): Promise<ZdSite | null> {
    const teamId = requireTeam(req, res);
    if (!teamId) return null;

    const site = (await Site.find(req.params.id)) as ZdSite | null;
    if (!site || Number(site.team_id) !== teamId) {
        res.status(404);
        res.json({ error: "Site not found." });
        return null;
    }
    return site;
}

function fail(res: any, error: unknown, fallback: string) {
    if (error instanceof ZeroDowntimeError) {
        res.status(error.status);
        return res.json({ error: error.message });
    }
    console.error(`[zero-downtime] ${fallback}`, error);
    res.status(500);
    return res.json({ error: fallback });
}

/** Runs `work` while no other zero-downtime change is running for the site. */
async function exclusive(site: ZdSite, res: any, work: () => Promise<unknown>) {
    if (busy.has(site.id)) {
        res.status(409);
        return res.json({ error: "Zero-downtime deploys are already being changed for this site." });
    }
    busy.add(site.id);
    try {
        return await work();
    } finally {
        busy.delete(site.id);
    }
}

export async function routes(router: Router, { auth }: { auth: (handler: Handler) => Handler }) {
    router.get(
        "/api/sites/:id/zero-downtime",
        auth(async (req, res) => {
            const site = await findOwned(req, res);
            if (!site) return;
            try {
                return res.json({ ...(await ZeroDowntime.state(site)), can_manage: hasRole(req as any, "admin") });
            } catch (error) {
                return fail(res, error, "Couldn't load the zero-downtime settings.");
            }
        }),
    );

    router.post(
        "/api/sites/:id/zero-downtime",
        auth(async (req, res) => {
            const site = await findOwned(req, res);
            if (!site) return;
            if (!requireRole(req as any, res as any, "admin")) return;
            if (!(await requireActive(res as any, Number(site.team_id)))) return;
            if (!guard(req as any, res as any)) return;

            return exclusive(site, res, async () => {
                try {
                    const { state, log } = await ZeroDowntime.enable(site);
                    await audit({
                        userId: Number(req.user?.userId),
                        teamId: Number(site.team_id),
                        serverId: site.server_id,
                        event: "site.zero_downtime_enabled",
                        level: "success",
                        message: `Zero-downtime deploys turned on for ${site.domain}.`,
                        meta: { site_id: site.id, mode: state.mode },
                    });
                    return res.json({ ...state, can_manage: true, log });
                } catch (error) {
                    return fail(res, error, "Couldn't turn zero-downtime deploys on.");
                }
            });
        }),
    );

    router.delete(
        "/api/sites/:id/zero-downtime",
        auth(async (req, res) => {
            const site = await findOwned(req, res);
            if (!site) return;
            if (!requireRole(req as any, res as any, "admin")) return;
            if (!guard(req as any, res as any)) return;

            return exclusive(site, res, async () => {
                try {
                    const { state, log } = await ZeroDowntime.disable(site);
                    await audit({
                        userId: Number(req.user?.userId),
                        teamId: Number(site.team_id),
                        serverId: site.server_id,
                        event: "site.zero_downtime_disabled",
                        level: "info",
                        message: `Zero-downtime deploys turned off for ${site.domain}.`,
                        meta: { site_id: site.id },
                    });
                    return res.json({ ...state, can_manage: true, log });
                } catch (error) {
                    return fail(res, error, "Couldn't turn zero-downtime deploys off.");
                }
            });
        }),
    );

    router.put(
        "/api/sites/:id/zero-downtime",
        auth(async (req, res) => {
            const site = await findOwned(req, res);
            if (!site) return;
            if (!requireRole(req as any, res as any, "admin")) return;
            if (!(await requireActive(res as any, Number(site.team_id)))) return;
            if (!guard(req as any, res as any)) return;

            try {
                const body = (req.body ?? {}) as Record<string, unknown>;
                const state = await ZeroDowntime.saveSettings(site, body);
                await audit({
                    userId: Number(req.user?.userId),
                    teamId: Number(site.team_id),
                    serverId: site.server_id,
                    event: "site.zero_downtime_settings",
                    level: "info",
                    message: `Zero-downtime settings changed for ${site.domain}.`,
                    meta: {
                        site_id: site.id,
                        health_path: state.health_path,
                        drain_seconds: state.drain_seconds,
                        shared_paths: state.shared_paths,
                    },
                });
                return res.json({ ...state, can_manage: true });
            } catch (error) {
                return fail(res, error, "Couldn't save the zero-downtime settings.");
            }
        }),
    );

    router.post(
        "/api/sites/:id/zero-downtime/rollback",
        auth(async (req, res) => {
            const site = await findOwned(req, res);
            if (!site) return;
            if (!requireRole(req as any, res as any, "admin")) return;
            if (!(await requireActive(res as any, Number(site.team_id)))) return;
            if (!guard(req as any, res as any)) return;

            try {
                if (!isZeroDowntime(site)) {
                    res.status(422);
                    return res.json({ error: "Rollbacks need zero-downtime deploys, which are off for this site." });
                }

                const live = (await Deployment.where("site_id", site.id).get()) as unknown as { status: string }[];
                if (live.some((d) => d.status === "queued" || d.status === "deploying")) {
                    res.status(409);
                    return res.json({ error: "A deployment is already queued or running. Cancel it, or wait for it to finish." });
                }

                const target = await ZeroDowntime.rollbackTarget(site);
                if (!target) {
                    res.status(422);
                    return res.json({ error: "There is no previous release to roll back to yet. One is kept after the next deploy." });
                }

                const userId = Number(req.user?.userId);
                const queued = await SiteDeployer.enqueue(site.id, userId, "rollback", {
                    releaseId: target.release_id,
                    commitSha: target.commit,
                    commitMessage: target.commit_message,
                });
                if (!queued) {
                    res.status(500);
                    return res.json({ error: "Couldn't queue the rollback." });
                }

                await audit({
                    userId,
                    teamId: Number(site.team_id),
                    serverId: site.server_id,
                    event: "site.rollback",
                    level: "info",
                    message: `Rollback of ${site.domain} to release ${target.release_id}${target.commit ? ` (${target.commit.slice(0, 7)})` : ""} queued.`,
                    meta: { site_id: site.id, release_id: target.release_id, deployment_id: queued.id },
                });

                return res.json({ deploy_status: "queued", deployment_id: queued.id, release_id: target.release_id });
            } catch (error) {
                return fail(res, error, "Couldn't queue the rollback.");
            }
        }),
    );
}
