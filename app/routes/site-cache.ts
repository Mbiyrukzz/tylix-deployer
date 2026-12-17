/**
 * Build cache cleanup for a site (app/services/SiteCache.ts). Team-scoped:
 * a site of another team answers 404. Reading is open to every member;
 * changing the settings or cleaning needs the admin role, and is refused
 * (402) while the team is view only.
 *
 * GET  /api/sites/:id/cache            settings, last measured size and dates
 * PUT  /api/sites/:id/cache            admin: { auto_clean, max_mb, max_age_days }
 * POST /api/sites/:id/cache/measure    any member: measure the size now
 * POST /api/sites/:id/cache/clean      admin: { mode: "trim" | "all" }; "trim" applies
 *                                      the settings now, "all" empties every build cache
 */

import type { Router, TylixRequest, TylixResponse } from "@tylix/core";
import { Site, type SiteAttributes } from "../models/Site.js";
import { CacheBusy, DEFAULT_POLICY, SiteCache, policyOf, readPolicyInput, type CacheReport } from "../services/SiteCache.js";
import { requireRole, requireTeam } from "../services/TeamScope.js";
import { withBillingLock } from "../services/BillingLock.js";

type Handler = Parameters<Router["post"]>[1];

async function ownedSite(req: TylixRequest, res: TylixResponse): Promise<SiteAttributes | null> {
    const teamId = requireTeam(req, res);
    if (!teamId) return null;
    const site = (await Site.find(req.params.id)) as SiteAttributes | null;
    if (!site || Number(site.team_id) !== teamId) {
        res.status(404);
        res.json({ error: "Site not found." });
        return null;
    }
    return site;
}

function present(site: SiteAttributes, report: CacheReport | null = null) {
    const policy = policyOf(site);
    return {
        auto_clean: policy.autoClean,
        max_mb: policy.maxMb,
        max_age_days: policy.maxAgeDays,
        defaults: { max_mb: DEFAULT_POLICY.maxMb, max_age_days: DEFAULT_POLICY.maxAgeDays },
        size_mb: site.cache_size_mb ?? null,
        checked_at: site.cache_checked_at ?? null,
        cleaned_at: site.cache_cleaned_at ?? null,
        deploying: site.deploy_status === "deploying" || site.deploy_status === "queued",
        ...(report ? { report } : {}),
    };
}

async function runAndAnswer(req: TylixRequest, res: TylixResponse, site: SiteAttributes, mode: "measure" | "trim" | "all") {
    try {
        const report = await SiteCache.run(site, mode, Number(req.user?.userId));
        const fresh = ((await Site.find(site.id)) as SiteAttributes | null) ?? site;
        return res.json(present(fresh, report));
    } catch (err) {
        res.status(err instanceof CacheBusy ? 409 : 502);
        return res.json({ error: err instanceof Error ? err.message : "The server couldn't be reached." });
    }
}

export async function routes(router: Router, { auth: baseAuth }: { auth: (handler: Handler) => Handler }) {
    const auth = withBillingLock(baseAuth);
    const write = (handler: Handler): Handler =>
        auth(async (req, res, next) => {
            if (!requireRole(req as any, res as any, "admin")) return;
            return handler(req, res, next);
        });

    router.get(
        "/api/sites/:id/cache",
        baseAuth(async (req, res) => {
            const site = await ownedSite(req, res);
            if (!site) return;
            return res.json(present(site));
        }),
    );

    router.put(
        "/api/sites/:id/cache",
        write(async (req, res) => {
            const site = await ownedSite(req, res);
            if (!site) return;
            const read = readPolicyInput(req.body);
            if ("errors" in read) {
                res.status(422);
                return res.json({ errors: read.errors });
            }
            const { policy } = read;
            await Site.update(site.id, {
                cache_auto_clean: policy.autoClean ? 1 : 0,
                cache_max_mb: policy.maxMb,
                cache_max_age_days: policy.maxAgeDays,
            });
            const fresh = ((await Site.find(site.id)) as SiteAttributes | null) ?? site;
            return res.json(present(fresh));
        }),
    );

    router.post(
        "/api/sites/:id/cache/measure",
        baseAuth(async (req, res) => {
            const site = await ownedSite(req, res);
            if (!site) return;
            return runAndAnswer(req, res, site, "measure");
        }),
    );

    router.post(
        "/api/sites/:id/cache/clean",
        write(async (req, res) => {
            const site = await ownedSite(req, res);
            if (!site) return;
            const mode = String(((req.body ?? {}) as Record<string, unknown>).mode ?? "");
            if (mode !== "trim" && mode !== "all") {
                res.status(422);
                return res.json({ error: 'mode must be "trim" or "all".' });
            }
            return runAndAnswer(req, res, site, mode);
        }),
    );
}
