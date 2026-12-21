/**
 * Whether a site works (services/SiteMonitor.ts). Any member of its team.
 *
 * GET  /api/sites/:id/health        the latest check, or null before the first one
 * POST /api/sites/:id/health        checks it now
 */

import type { Router } from "@tylix/core";
import { Site } from "../models/Site.js";
import { SiteHealth, type SiteHealthAttributes } from "../models/SiteHealth.js";
import { siteReason } from "../services/AlertRules.js";
import { Alerts } from "../services/Alerts.js";
import { withBillingLock } from "../services/BillingLock.js";
import { createGuard } from "../services/RouteGuard.js";
import { SiteMonitor, healthView, siteUrl, type CheckedSite, type SiteHealthView } from "../services/SiteMonitor.js";
import { requireTeam } from "../services/TeamScope.js";

type Handler = Parameters<Router["get"]>[1];
type Req = Parameters<Handler>[0];
type Res = Parameters<Handler>[1];

async function ownedSite(req: Req, res: Res): Promise<CheckedSite | null> {
    const teamId = requireTeam(req, res);
    if (!teamId) return null;
    const site = (await Site.query()
        .select("id", "team_id", "server_id", "domain", "status", "ssl_mode", "ssl_status")
        .where("id", Number(req.params.id))
        .first()) as unknown as CheckedSite | null;
    if (site && Number(site.team_id) === teamId) return site;
    res.status(404);
    res.json({ error: "Site not found." });
    return null;
}

const answer = (site: CheckedSite, health: SiteHealthView | null) => ({
    url: siteUrl(site),
    health: health ? { ...health, why: health.reason ? siteReason(health.reason, health.status) : "" } : null,
});

export async function routes(router: Router, { auth: baseAuth }: { auth: (handler: Handler) => Handler }) {
    const auth = withBillingLock(baseAuth);
    const checkGuard = createGuard({ max: 10, windowMs: 60_000, what: "checks" });

    router.get("/api/sites/:id/health", auth(async (req, res) => {
        const site = await ownedSite(req, res);
        if (!site) return;
        const row = (await SiteHealth.query().where("site_id", site.id).first()) as unknown as SiteHealthAttributes | null;
        return res.json(answer(site, healthView(row && row.url === siteUrl(site) ? row : null)));
    }));

    router.post("/api/sites/:id/health", auth(async (req, res) => {
        const site = await ownedSite(req, res);
        if (!site) return;
        if (!checkGuard(req, res)) return;
        return res.json(answer(site, await SiteMonitor.checkNow(Number(site.id), Alerts.raise)));
    }));
}
