/**
 * Scheduled deploys for a site: deploy at a time someone picks, such as
 * midnight on release day. How they run is described in
 * app/services/ScheduledDeploys.ts.
 *
 * GET    /api/sites/:id/scheduled-deploys        any member: upcoming and recent schedules
 * POST   /api/sites/:id/scheduled-deploys        admin: { run_at: ISO time, time_zone: IANA name }
 * DELETE /api/sites/:id/scheduled-deploys/:sid   admin: cancel an upcoming schedule
 *
 * Team-scoped (another team's site answers 404). Scheduling is refused while
 * the team is view only; cancelling never is. Both are rate limited per user
 * and written to the server log.
 */

import type { Router } from "@tylix/core";
import { Site } from "../models/Site.js";
import { createGuard, audit } from "../services/RouteGuard.js";
import { requireTeam, requireRole, hasRole } from "../services/TeamScope.js";
import { requireActive } from "../services/EntitlementService.js";
import { canDeploy, type DeployRow } from "../services/SiteDeployer.js";
import { ScheduledDeploys, ScheduleError, isoTime, type ScheduleSite } from "../services/ScheduledDeploys.js";

type Handler = Parameters<Router["post"]>[1];

const guard = createGuard({ max: 30, windowMs: 15 * 60_000, scope: "user", what: "scheduled deploy changes" });

async function findOwned(req: any, res: any): Promise<(ScheduleSite & DeployRow) | null> {
    const teamId = requireTeam(req, res);
    if (!teamId) return null;

    const site = (await Site.find(req.params.id)) as (ScheduleSite & DeployRow) | null;
    if (!site || Number(site.team_id) !== teamId) {
        res.status(404);
        res.json({ error: "Site not found." });
        return null;
    }
    return site;
}

export async function routes(router: Router, { auth }: { auth: (handler: Handler) => Handler }) {
    router.get(
        "/api/sites/:id/scheduled-deploys",
        auth(async (req, res) => {
            const site = await findOwned(req, res);
            if (!site) return;
            return res.json({ ...(await ScheduledDeploys.list(site.id)), can_manage: hasRole(req as any, "admin") });
        }),
    );

    router.post(
        "/api/sites/:id/scheduled-deploys",
        auth(async (req, res) => {
            const site = await findOwned(req, res);
            if (!site) return;
            if (!requireRole(req as any, res as any, "admin")) return;
            if (!(await requireActive(res as any, Number(site.team_id)))) return;
            if (!guard(req as any, res as any)) return;

            if (!canDeploy(site)) {
                res.status(422);
                return res.json({ error: "This site has no repository to deploy from." });
            }

            try {
                const userId = Number(req.user?.userId);
                const body = (req.body ?? {}) as { run_at?: unknown; time_zone?: unknown };
                const row = await ScheduledDeploys.create(site, userId, body.run_at, body.time_zone);

                await audit({
                    userId,
                    teamId: Number(site.team_id),
                    serverId: site.server_id,
                    event: "site.scheduled_deploy_created",
                    level: "info",
                    message: `A deploy of ${site.domain} was scheduled for ${isoTime(row.run_at)} (${row.time_zone}).`,
                    meta: { site_id: site.id, schedule_id: row.id, run_at: isoTime(row.run_at), branch: site.branch },
                });

                res.status(201);
                return res.json({ ...(await ScheduledDeploys.list(site.id)), can_manage: true });
            } catch (error) {
                if (error instanceof ScheduleError) {
                    res.status(error.status);
                    return res.json({ error: error.message });
                }
                console.error("[scheduled-deploys] create:", error);
                res.status(500);
                return res.json({ error: "Couldn't schedule the deploy." });
            }
        }),
    );

    router.delete(
        "/api/sites/:id/scheduled-deploys/:sid",
        auth(async (req, res) => {
            const site = await findOwned(req, res);
            if (!site) return;
            if (!requireRole(req as any, res as any, "admin")) return;
            if (!guard(req as any, res as any)) return;

            const row = await ScheduledDeploys.cancel(site, Number(req.params.sid));
            if (!row) {
                res.status(409);
                return res.json({ error: "That deploy isn't scheduled any more: it has already run or was cancelled." });
            }

            await audit({
                userId: Number(req.user?.userId),
                teamId: Number(site.team_id),
                serverId: site.server_id,
                event: "site.scheduled_deploy_cancelled",
                level: "info",
                message: `The deploy of ${site.domain} scheduled for ${isoTime(row.run_at)} was cancelled.`,
                meta: { site_id: site.id, schedule_id: row.id },
            });

            return res.json({ ...(await ScheduledDeploys.list(site.id)), can_manage: true });
        }),
    );
}
