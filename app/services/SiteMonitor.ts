/**
 * Checks that each website works, for Alerts and the sites pages.
 *
 * Alerts calls check() about once a minute, in the one process that holds its
 * lease. The rules are those of ServerMonitor: a request every OK_MS, every
 * RETRY_MS while a site isn't answering, and down after several failures in a
 * row over several minutes (AlertRules.nextHealth). One alert per outage, and
 * one when it is over.
 *
 *   - Only a site that has worked once can go down. Before that its domain may
 *     not even point at the server yet, and whoever is setting it up is looking.
 *   - While a site is being deployed it isn't checked: without zero-downtime
 *     deploys it is expected to be away for a moment.
 *   - When the site's server can't be reached either, the server's alert says it
 *     all. The sites on it only show as down.
 *   - When no site answers, Flux's own connection is checked first.
 */

import { Deployment } from "../models/Deployment.js";
import { ServerHealth, type ServerHealthAttributes } from "../models/ServerHealth.js";
import { Site } from "../models/Site.js";
import { SiteHealth, type SiteHealthAttributes } from "../models/SiteHealth.js";
import { nextHealth, siteBackText, siteDownText, type Health } from "./AlertRules.js";
import { parseTime } from "./DeployState.js";
import { ServerMonitor, inParallel, type Raise } from "./ServerMonitor.js";
import { probeSite, type Probe } from "./SiteProbe.js";
import { teamIdOfRow } from "./TeamScope.js";

const OK_MS = 5 * 60_000;
const RETRY_MS = 60_000;
/** After this long down, trying every minute no longer tells anyone anything sooner. */
const RETRY_FOR_MS = 15 * 60_000;
/** How long a server that just stopped answering gets the benefit of the doubt. */
const SERVER_FIRST_MS = 15 * 60_000;
/** A deploy that has shown no sign of life for this long isn't running any more. */
const DEPLOY_DEAD_MS = 5 * 60_000;
const CHECK_AT_ONCE = 20;

export interface CheckedSite {
    id: number;
    user_id: number;
    team_id: number | null;
    server_id: number;
    domain: string;
    status: string;
    deploy_status: string;
    ssl_mode: string;
    ssl_status: string;
}
const COLUMNS = ["id", "user_id", "team_id", "server_id", "domain", "status", "deploy_status", "ssl_mode", "ssl_status"];

/** What the sites pages show. */
export interface SiteHealthView {
    state: "up" | "failing" | "down" | "unseen";
    status: number;
    ms: number;
    reason: string;
    checked_at: number;
    down_since: number;
}

export const healthView = (row: SiteHealthAttributes | null | undefined): SiteHealthView | null =>
    row
        ? {
              state: row.state as SiteHealthView["state"], status: Number(row.status_code), ms: Number(row.response_ms),
              reason: row.reason, checked_at: Number(row.checked_at), down_since: Number(row.down_since),
          }
        : null;

/** The address visitors use. An expired certificate still counts as https: that is the problem. */
export function siteUrl(site: Pick<CheckedSite, "domain" | "ssl_mode" | "ssl_status">): string {
    const secure = (site.ssl_mode === "letsencrypt" || site.ssl_mode === "custom") && site.ssl_status === "active";
    return `${secure ? "https" : "http"}://${site.domain}/`;
}

const nextAt = new Map<number, number>();
let onlineCheckWorks = false;

/** Sites with a deploy running right now. A site still marked as deploying after its runner died is checked. */
async function deployingNow(sites: CheckedSite[], now: number): Promise<Set<number>> {
    const ids = sites.filter((x) => x.deploy_status === "deploying").map((x) => Number(x.id));
    if (ids.length === 0) return new Set();
    const rows = (await Deployment.query().select("site_id", "started_at", "heartbeat_at").whereIn("site_id", ids).where("status", "deploying").get()) as unknown as {
        site_id: number; started_at: unknown; heartbeat_at: unknown;
    }[];
    return new Set(
        rows
            .filter((r) => now - Math.max(parseTime(r.heartbeat_at) || 0, parseTime(r.started_at) || 0) < DEPLOY_DEAD_MS)
            .map((r) => Number(r.site_id)),
    );
}

export const SiteMonitor = {
    /** Replaced in tests. */
    probe: (url: string): Promise<Probe> => probeSite(url),

    /** Checks every site that is due. Never throws for one site's sake. */
    async check(raise: Raise, now = Date.now()): Promise<void> {
        const all = (await Site.query().select(COLUMNS).get()) as unknown as CheckedSite[];
        const rows = (await SiteHealth.all()) as unknown as SiteHealthAttributes[];
        const ids = new Set(all.map((x) => Number(x.id)));
        for (const id of nextAt.keys()) if (!ids.has(id)) nextAt.delete(id);
        for (const r of rows) if (!ids.has(Number(r.site_id))) await SiteHealth.delete(r.id);

        const ready = all.filter((x) => x.status === "ready");
        const busy = await deployingNow(ready, now);
        const due = ready.filter((x) => !busy.has(Number(x.id)) && now >= (nextAt.get(Number(x.id)) ?? 0));
        if (due.length === 0) return;
        if (!onlineCheckWorks) onlineCheckWorks = await ServerMonitor.fluxIsOnline();

        const results: { site: CheckedSite; probe: Probe }[] = [];
        await inParallel(due, CHECK_AT_ONCE, async (site) => {
            nextAt.set(Number(site.id), now + OK_MS);
            results.push({ site, probe: await SiteMonitor.probe(siteUrl(site)) });
        });

        const anyAnswer = results.some((r) => r.probe.status > 0 || r.probe.failure === "certificate");
        if (!anyAnswer && onlineCheckWorks && !(await ServerMonitor.fluxIsOnline())) {
            console.warn("[monitor] Flux itself seems to be offline; no site was judged.");
            for (const r of results) nextAt.set(Number(r.site.id), now + RETRY_MS);
            return;
        }

        const health = new Map(rows.map((r) => [Number(r.site_id), r]));
        const servers = new Map(((await ServerHealth.all()) as unknown as ServerHealthAttributes[]).map((r) => [Number(r.server_id), r]));
        for (const r of results) {
            try {
                await SiteMonitor.judge(r.site, r.probe, health.get(Number(r.site.id)) ?? null, servers.get(Number(r.site.server_id)) ?? null, raise, now);
            } catch (error) {
                console.error(`[monitor] site ${r.site.id}:`, error instanceof Error ? error.message : error);
            }
        }
    },

    async judge(
        tried: CheckedSite,
        probe: Probe,
        row: SiteHealthAttributes | null,
        server: ServerHealthAttributes | null,
        raise: Raise,
        now: number,
    ): Promise<void> {
        const id = Number(tried.id);
        const url = siteUrl(tried);
        // It may have been edited, removed or deployed while the request was under way.
        const site = (await Site.query().select(COLUMNS).where("id", id).first()) as unknown as CheckedSite | null;
        if (!site || site.status !== "ready" || siteUrl(site) !== url) return;
        if (probe.failure && (await deployingNow([site], now)).size > 0) return;

        const known = row && row.url === url ? row : null;
        const works = probe.failure === "";
        const latest = { url, status_code: probe.status, response_ms: probe.ms, reason: probe.failure, checked_at: now };
        const save = async (state: SiteHealthView["state"], h: Health) => {
            const data = {
                ...latest, state, watched: state === "unseen" ? 0 : 1,
                down_since: h.downSince, failed_at: h.failedAt, failures: h.failures, alerted: h.alerted ? 1 : 0,
            };
            if (row) await SiteHealth.update(row.id, data);
            else await SiteHealth.create({ site_id: id, ...data });
        };
        const before: Health = {
            downSince: Number(known?.down_since ?? 0),
            failedAt: Number(known?.failed_at ?? 0),
            failures: Number(known?.failures ?? 0),
            alerted: Number(known?.alerted ?? 0) === 1,
        };

        if (!works && Number(known?.watched ?? 0) !== 1) {
            await save("unseen", { downSince: 0, failedAt: 0, failures: 0, alerted: false });
            return;
        }

        const { health, down, back } = nextHealth(before, works, now);
        const alert = {
            teamId: await teamIdOfRow(site),
            event: "site" as const,
            subject: `site-up:${id}`,
            path: `/servers/${site.server_id}/sites/${id}`,
        };

        const serverFailing = server !== null && Number(server.failures) > 0;
        const serverSaysIt = serverFailing && (Number(server.alerted) === 1 || now - Number(server.down_since) < SERVER_FIRST_MS);
        if (down && !health.alerted && !serverSaysIt) {
            const text = siteDownText(site.domain, probe.failure, probe.status, health.downSince);
            // "off": the team doesn't want these now. If that changes during the outage, it is told then.
            health.alerted = (await raise({ ...alert, key: `site:${id}:${health.downSince}`, ...text })) !== "off";
        }
        if (back) {
            await raise({ ...alert, key: `site:${id}:${before.downSince}:back`, ...siteBackText(site.domain, now - before.downSince) });
        }
        await save(works ? "up" : down ? "down" : "failing", health);
        if (!works && now - health.downSince < RETRY_FOR_MS) nextAt.set(id, now + RETRY_MS);
    },

    /** One check right now, for the Check now button. It counts like any other. */
    async checkNow(siteId: number, raise: Raise, now = Date.now()): Promise<SiteHealthView | null> {
        const site = (await Site.query().select(COLUMNS).where("id", siteId).first()) as unknown as CheckedSite | null;
        if (!site || site.status !== "ready") return null;
        const probe = await SiteMonitor.probe(siteUrl(site));
        const find = async () => (await SiteHealth.query().where("site_id", siteId).first()) as unknown as SiteHealthAttributes | null;
        const server = (await ServerHealth.query().where("server_id", site.server_id).first()) as unknown as ServerHealthAttributes | null;
        await SiteMonitor.judge(site, probe, await find(), server, raise, now);
        return healthView(await find());
    },
};
