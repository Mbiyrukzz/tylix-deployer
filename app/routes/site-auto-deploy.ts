/**
 * Auto deploy for a site: a push to its branch queues a deployment.
 * How it works is described in app/services/AutoDeploy.ts.
 *
 * GET    /api/sites/:id/auto-deploy   any member: on or off, webhook URL, last push.
 *                                     Admins also get the secret while the webhook
 *                                     has to be added by hand.
 * POST   /api/sites/:id/auto-deploy   admin: turn on (adds the webhook to the repository)
 * DELETE /api/sites/:id/auto-deploy   admin: turn off (removes the webhook)
 *
 * POST   /api/webhooks/sites/:id      GitHub / GitLab call this on a push. No sign-in:
 *                                     the signature (GitHub) or token (GitLab) is the proof.
 *
 * Team-scoped (another team's site answers 404). Turning it on is refused
 * while the team is view only; turning it off never is. Both are rate limited
 * per user and written to the server log.
 */

import type { Router } from "@tylix/core";
import { Site } from "../models/Site.js";
import { createGuard, audit } from "../services/RouteGuard.js";
import { requireTeam, requireRole, hasRole } from "../services/TeamScope.js";
import { requireActive } from "../services/EntitlementService.js";
import { AutoDeploy, AutoDeployError, type AutoDeploySite } from "../services/AutoDeploy.js";

type Handler = Parameters<Router["post"]>[1];

const guard = createGuard({ max: 20, windowMs: 15 * 60_000, scope: "user", what: "auto deploy changes" });

/** One change per site at a time: enabling twice at once would add two hooks. */
const busy = new Set<number>();

async function findOwned(req: any, res: any): Promise<AutoDeploySite | null> {
    const teamId = requireTeam(req, res);
    if (!teamId) return null;

    const site = (await Site.find(req.params.id)) as AutoDeploySite | null;
    if (!site || Number(site.team_id) !== teamId) {
        res.status(404);
        res.json({ error: "Site not found." });
        return null;
    }
    return site;
}

export async function routes(router: Router, { auth }: { auth: (handler: Handler) => Handler }) {
    router.get(
        "/api/sites/:id/auto-deploy",
        auth(async (req, res) => {
            const site = await findOwned(req, res);
            if (!site) return;
            const admin = hasRole(req as any, "admin");
            return res.json({ ...(await AutoDeploy.state(site, admin)), can_manage: admin });
        }),
    );

    router.post(
        "/api/sites/:id/auto-deploy",
        auth(async (req, res) => {
            const site = await findOwned(req, res);
            if (!site) return;
            if (!requireRole(req as any, res as any, "admin")) return;
            if (!(await requireActive(res as any, Number(site.team_id)))) return;
            if (!guard(req as any, res as any)) return;

            if (busy.has(site.id)) {
                res.status(409);
                return res.json({ error: "Auto deploy is already being changed for this site." });
            }

            busy.add(site.id);
            try {
                const userId = Number(req.user?.userId);
                const { state, warning } = await AutoDeploy.enable(site, userId);

                await audit({
                    userId,
                    teamId: Number(site.team_id),
                    serverId: site.server_id,
                    event: "site.auto_deploy_enabled",
                    level: warning ? "warning" : "success",
                    message: `Auto deploy turned on for ${site.domain}: pushes to ${site.branch} deploy it.${
                        warning ? " The webhook has to be added to the repository by hand." : ""
                    }`,
                    meta: { site_id: site.id, repository: site.repository, branch: site.branch, webhook: state.registered },
                });

                return res.json({ ...state, can_manage: true, warning });
            } catch (error) {
                if (error instanceof AutoDeployError) {
                    res.status(error.status);
                    return res.json({ error: error.message });
                }
                console.error("[auto-deploy] enable:", error);
                res.status(500);
                return res.json({ error: "Couldn't turn auto deploy on." });
            } finally {
                busy.delete(site.id);
            }
        }),
    );

    router.delete(
        "/api/sites/:id/auto-deploy",
        auth(async (req, res) => {
            const site = await findOwned(req, res);
            if (!site) return;
            if (!requireRole(req as any, res as any, "admin")) return;
            if (!guard(req as any, res as any)) return;

            if (busy.has(site.id)) {
                res.status(409);
                return res.json({ error: "Auto deploy is already being changed for this site." });
            }

            busy.add(site.id);
            try {
                const warning = await AutoDeploy.disable(site);
                const userId = Number(req.user?.userId);

                await audit({
                    userId,
                    teamId: Number(site.team_id),
                    serverId: site.server_id,
                    event: "site.auto_deploy_disabled",
                    level: "info",
                    message: `Auto deploy turned off for ${site.domain}.`,
                    meta: { site_id: site.id },
                });

                const fresh = (await Site.find(site.id)) as AutoDeploySite;
                return res.json({ ...(await AutoDeploy.state(fresh, true)), can_manage: true, warning });
            } catch (error) {
                console.error("[auto-deploy] disable:", error);
                res.status(500);
                return res.json({ error: "Couldn't turn auto deploy off." });
            } finally {
                busy.delete(site.id);
            }
        }),
    );

    // GitHub / GitLab call this. No auth: the signature is the proof.
    router.post("/api/webhooks/sites/:id", (async (req: any, res: any) => {
        try {
            const raw: string = req.rawBody ? String(req.rawBody) : "";
            const answer = await AutoDeploy.handlePush(Number(req.params?.id), req.headers ?? {}, raw, req.body);
            return res.status(answer.status).json(answer.body);
        } catch (error) {
            console.error("[auto-deploy] webhook:", error);
            // 500 makes GitHub / GitLab show the delivery as failed (and lets it be redelivered).
            return res.status(500).json({ error: "Failed." });
        }
    }) as Handler);
}
