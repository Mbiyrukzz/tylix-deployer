/**
 * The server and site pages used to take their id from the query string
 * (/servers/site-deploy?id=12). They now carry it in the path:
 *
 *   /servers/:id                          the server (was server-detail?id=)
 *   /servers/:id/<tab>                    backups, cron-jobs, databases, firewall, import,
 *                                         logs, packages, settings, sites, ssh-keys,
 *                                         terminal, workers (was server-<tab>?id=)
 *   /servers/:id/sites/create             was site-create?id=<server>
 *   /servers/:id/sites/:siteId[/<tab>]    commands, deploy, logs, redirects, settings,
 *                                         ssl, terminal (was site-<tab>?id=<site>)
 *   /servers/provisioning/:id             was server-detail?provision=
 *
 * Old links (bookmarks, emails, browser history) land here and are sent on.
 * Routes are matched before pages, so without these /servers/site-deploy
 * would open the server page with "site-deploy" as its id.
 *
 * A site's old URL has no server id. It goes to /sites?open=<site>&tab=<tab>,
 * and the sites page looks the site up through the team-scoped API (which
 * also signs the visitor in, or renews the session, as any page does) and
 * moves on to the new URL. Server URLs need no lookup.
 */

import type { Router, TylixRequest, TylixResponse } from "@tylix/core";

const SERVER_TABS = ["backups", "cron-jobs", "databases", "firewall", "import", "logs", "packages", "settings", "sites", "ssh-keys", "terminal", "workers"];
const SITE_TABS = ["commands", "deploy", "logs", "redirects", "settings", "ssl", "terminal"];

function send(res: TylixResponse, location: string, status: 301 | 302) {
    res.statusCode = status;
    res.setHeader("Location", location);
    res.setHeader("Cache-Control", status === 301 ? "public, max-age=86400" : "no-store");
    res.end();
}

/** The query string without `id` (and `provision`), for the new URL. */
function restOf(req: TylixRequest, drop: string[] = ["id"]): string {
    const url = new URL(req.url ?? "/", "http://flux.local");
    for (const name of drop) url.searchParams.delete(name);
    const rest = url.searchParams.toString();
    return rest ? `?${rest}` : "";
}

function idOf(req: TylixRequest, name = "id"): string | null {
    const url = new URL(req.url ?? "/", "http://flux.local");
    const value = url.searchParams.get(name) ?? "";
    return /^\d{1,12}$/.test(value) ? value : null;
}

/** The new URL of an old one, or null when it isn't one of ours. Exported for tests. */
export function serverTarget(page: string, id: string | null, provision: string | null): string | null {
    if (page === "detail") {
        if (provision) return `/servers/provisioning/${provision}`;
        return id ? `/servers/${id}` : "/servers";
    }
    if (SERVER_TABS.includes(page)) return id ? `/servers/${id}/${page}` : "/servers";
    return null;
}

/** Where an old site URL goes: the sites page, which finds the site's server. */
export function siteTarget(page: string, siteId: string | null): string | null {
    if (page !== "detail" && !SITE_TABS.includes(page)) return null;
    if (!siteId) return "/sites";
    return `/sites?open=${siteId}` + (page === "detail" ? "" : `&tab=${page}`);
}

export async function routes(router: Router) {
    for (const page of ["detail", ...SERVER_TABS]) {
        router.get(`/servers/server-${page}`, async (req, res) => {
            const target = serverTarget(page, idOf(req), idOf(req, "provision"));
            return send(res, (target ?? "/servers") + restOf(req, ["id", "provision"]), 301);
        });
    }

    router.get("/servers/site-create", async (req, res) => {
        const id = idOf(req);
        return send(res, (id ? `/servers/${id}/sites/create` : "/sites") + restOf(req), 301);
    });

    for (const page of ["detail", ...SITE_TABS]) {
        router.get(`/servers/site-${page}`, async (req, res) => {
            return send(res, siteTarget(page, idOf(req)) ?? "/sites", 302);
        });
    }
}
