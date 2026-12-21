/**
 * Staging copies of a site (services/StagingCopy.ts). Team-scoped: a site on
 * another team answers 404. Any member can look; changes need the admin role
 * and answer 402 while the team is view only.
 *
 * GET  /api/sites/:id/staging              a live site: its copies, whether it can be copied
 *                                          and the form's suggestions. A copy: what it was
 *                                          made from and how the last copy went.
 * POST /api/sites/:id/staging              admin, a live site: { domain, branch, isolated_user?,
 *                                          database_ids: [], copy_files, protect } makes a copy.
 *                                          202 with the new site; the CopyToStaging job does the work.
 * POST /api/sites/:id/staging/refresh      admin, a copy: { databases, files } copies the live data
 *                                          again. Replaces the copy's databases.
 * POST /api/sites/:id/staging/retry        admin, a copy that failed to be made: try again
 * PUT  /api/sites/:id/staging/protection   admin, a copy: { protect, new_password? } turns the
 *                                          password on or off, or picks a new one
 * GET  /api/sites/:id/staging/password     admin, a copy: { user, password }
 * GET  /api/sites/:id/staging/env          admin, a copy: its environment next to the live one (masked)
 * GET  /api/sites/:id/dns-check            ?domain=&wildcard=1: does it point at the server (public DNS)
 * POST /api/sites/:id/copies-ticket        a ticket for the live "sitecopies" channel
 */

import type { Router, TylixRequest, TylixResponse } from "@tylix/core";
import { dispatch } from "@tylix/core";
import { Site } from "../models/Site.js";
import { Server } from "../models/Server.js";
import { ServerDatabase } from "../models/ServerDatabase.js";
import { CryptoService } from "../services/CryptoService.js";
import { withBillingLock } from "../services/BillingLock.js";
import { requireWithin } from "../services/EntitlementService.js";
import { audit, createGuard } from "../services/RouteGuard.js";
import { hasRole, requireRole, requireTeam } from "../services/TeamScope.js";
import { needsPort } from "../services/SiteTypes.js";
import { checkDns } from "../services/DnsCheck.js";
import { envDiff } from "../services/EnvDiff.js";
import { channelUrl, signSiteDeployTicket } from "../services/SiteDeployTicket.js";
import { engineLabel } from "../services/DatabaseEnv.js";
import {
    StagingCopy,
    freePort,
    newAuthPassword,
    readInfo,
    suggestDomain,
    suggestUser,
    taskRunning,
    unsupportedReason,
    type StagingInfo,
} from "../services/StagingCopy.js";

type Handler = Parameters<Router["get"]>[1];

interface SiteRow {
    id: number;
    user_id: number;
    team_id: number;
    server_id: number;
    source_control_id: number;
    type: string;
    domain: string;
    aliases: string;
    isolated_user: string;
    php_version: string;
    port: number;
    repository: string;
    branch: string;
    web_directory: string;
    app_directory: string;
    backend_directory: string;
    build_command: string;
    start_command: string;
    install_deps: number;
    spa_fallback: number;
    status: string;
    deploy_script: string;
    env_content: string;
    origin: string | null;
    staging_of: number | null;
    staging_info: string | null;
    [key: string]: unknown;
}

const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const USER = /^[a-z][a-z0-9_-]{0,31}$/;
const BRANCH = /^[A-Za-z0-9._\/-]{1,100}$/;
const RESERVED_USERS = ["root", "www-data", "nginx", "ubuntu", "admin", "tylix", "mysql", "postgres", "redis"];
const MAX_COPIES = 5;

const s = (v: unknown) => String(v ?? "");
const createGuardPerTeam = createGuard({ max: 10, windowMs: 60 * 60_000, scope: "team", what: "staging copies" });
const dnsGuard = createGuard({ max: 60, windowMs: 60_000, scope: "user", what: "DNS checks" });
const refreshGuard = createGuard({ max: 20, windowMs: 60 * 60_000, scope: "user", what: "staging refreshes" });

const decrypt = (value: unknown) => {
    try {
        return value ? CryptoService.decrypt(s(value)) : "";
    } catch {
        return "";
    }
};

/** The site in :id on the caller's team, or answers 404 itself. */
async function teamSite(req: TylixRequest, res: TylixResponse): Promise<SiteRow | null> {
    const teamId = requireTeam(req, res);
    if (!teamId) return null;
    const site = (await Site.find(Number(req.params.id))) as SiteRow | null;
    if (!site || Number(site.team_id) !== teamId) {
        res.status(404);
        res.json({ error: "Site not found." });
        return null;
    }
    return site;
}

/** A staging copy on the caller's team, or answers itself. */
async function teamCopy(req: TylixRequest, res: TylixResponse): Promise<SiteRow | null> {
    const site = await teamSite(req, res);
    if (!site) return null;
    if (!Number(site.staging_of)) {
        res.status(422);
        res.json({ error: "This site isn't a staging copy." });
        return null;
    }
    return site;
}

function taskView(info: StagingInfo) {
    return info.task
        ? { ...info.task, running: taskRunning(info), started_at: new Date(info.task.started_at).toISOString(), finished_at: info.task.finished_at ? new Date(info.task.finished_at).toISOString() : null }
        : null;
}

export async function routes(router: Router, { auth: baseAuth }: { auth: (handler: Handler) => Handler }) {
    const auth = withBillingLock(baseAuth);
    const admin = (handler: Handler): Handler =>
        auth(async (req, res, next) => {
            if (!requireRole(req as never, res as never, "admin")) return;
            return handler(req, res, next);
        });

    router.get(
        "/api/sites/:id/staging",
        auth(async (req, res) => {
            const site = await teamSite(req, res);
            if (!site) return;
            const canEdit = hasRole(req, "admin");

            if (Number(site.staging_of)) {
                const info = readInfo(site.staging_info);
                const live = (await Site.find(Number(site.staging_of))) as SiteRow | null;
                const sameTeam = live && Number(live.team_id) === Number(site.team_id);
                return res.json({
                    is_copy: true,
                    can_edit: canEdit,
                    live: sameTeam ? { id: Number(live.id), domain: live.domain, server_id: Number(live.server_id) } : null,
                    databases: info.databases.map((d) => ({ name: d.copy_name, from: d.source_name, engine: engineLabel(d.engine) })),
                    copy_files: info.copy_files,
                    protect: info.protect,
                    auth_user: info.auth_user,
                    status: site.status,
                    task: taskView(info),
                    preview: info.preview
                        ? { number: info.preview.number, title: info.preview.title, url: info.preview.url, author: info.preview.author, branch: info.preview.branch, closing: info.preview.closed_at > 0 }
                        : null,
                });
            }

            const copies = (await Site.query().select("id", "domain", "status", "branch", "server_id").where("staging_of", site.id).where("team_id", Number(site.team_id)).whereNull("preview_number").get()) as unknown as SiteRow[];
            const used = (await Site.onServer(site.server_id, ["isolated_user"])).map((x) => x.isolated_user);
            return res.json({
                is_copy: false,
                can_edit: canEdit,
                reason: unsupportedReason(site),
                max_copies: MAX_COPIES,
                copies: copies.map((c) => ({ id: Number(c.id), domain: c.domain, status: c.status, branch: c.branch, server_id: Number(c.server_id) })),
                databases: await StagingCopy.databasesFor(site),
                suggestion: {
                    domain: suggestDomain(site.domain),
                    branch: site.branch,
                    isolated_user: USER.test(site.isolated_user) ? suggestUser(site.isolated_user, used) : "",
                },
            });
        }),
    );

    // A short-lived ticket for the live "sitecopies" channel (SiteCopiesChannel). Any member may
    // watch: the channel only says "read again", and the page reads through these routes.
    router.post(
        "/api/sites/:id/copies-ticket",
        auth(async (req, res) => {
            const site = await teamSite(req, res);
            if (!site) return;
            return res.json({ ticket: signSiteDeployTicket(Number(req.user?.userId), Number(site.id), "sitecopies"), url: channelUrl("sitecopies") });
        }),
    );

    // Does an address (or, with wildcard=1, every name under it) point at the site's server?
    // Used by the Staging and Previews forms before anything is made. Only reads public DNS.
    router.get(
        "/api/sites/:id/dns-check",
        auth(async (req, res) => {
            const site = await teamSite(req, res);
            if (!site) return;
            if (!dnsGuard(req, res)) return;
            const server = (await Server.find(site.server_id)) as { team_id: number; host: string } | null;
            if (!server || Number(server.team_id) !== Number(site.team_id)) {
                res.status(404);
                return res.json({ error: "Server not found." });
            }
            const q = (req.query ?? {}) as Record<string, unknown>;
            return res.json(await checkDns(s(q.domain), s(server.host), s(q.wildcard) === "1"));
        }),
    );

    router.post(
        "/api/sites/:id/staging",
        admin(async (req, res) => {
            const live = await teamSite(req, res);
            if (!live) return;
            const teamId = Number(live.team_id);

            const reason = unsupportedReason(live);
            if (reason) {
                res.status(422);
                return res.json({ error: reason });
            }

            const b = (req.body ?? {}) as Record<string, unknown>;
            const errors: Record<string, string[]> = {};
            const fail = (field: string, message: string) => (errors[field] ||= []).push(message);

            const onServer = await Site.onServer(live.server_id, ["domain", "isolated_user", "port", "type"]);
            const copies = (await Site.query().select("id").where("staging_of", live.id).whereNull("preview_number").get()).length;
            if (copies >= MAX_COPIES) {
                res.status(422);
                return res.json({ error: `A site can have at most ${MAX_COPIES} staging copies. Delete one first.` });
            }

            const domain = s(b.domain).trim().toLowerCase();
            if (!DOMAIN.test(domain)) fail("domain", "Enter a valid domain, e.g. staging.example.com.");
            else if (onServer.some((x) => x.domain === domain)) fail("domain", "That domain already exists on this server.");

            const branch = s(b.branch).trim() || live.branch;
            if (!BRANCH.test(branch) || branch.includes("..")) fail("branch", "That branch name isn't valid.");

            let user = s(b.isolated_user).trim().toLowerCase();
            if (!user) user = suggestUser(live.isolated_user, onServer.map((x) => x.isolated_user));
            if (!USER.test(user) || RESERVED_USERS.includes(user)) fail("isolated_user", "Use 1–32 lowercase letters, digits, - or _, starting with a letter (not a reserved name).");
            else if (onServer.some((x) => x.isolated_user === user)) fail("isolated_user", "That user is already used on this server.");

            const ids = Array.isArray(b.database_ids) ? [...new Set(b.database_ids.map(Number))] : [];
            if (ids.some((n) => !Number.isInteger(n) || n <= 0)) fail("database_ids", "One of the databases isn't valid.");
            else if (ids.length > 10) fail("database_ids", "Copy at most 10 databases.");
            else if (ids.length) {
                const found = (await ServerDatabase.query().select("id").where("server_id", live.server_id).whereIn("id", ids).get()).length;
                if (found !== ids.length) fail("database_ids", "One of the databases isn't on this server.");
            }

            const port = needsPort(live.type) ? freePort(onServer.filter((x) => needsPort(x.type)).map((x) => Number(x.port))) : 0;

            if (Object.keys(errors).length) {
                res.status(422);
                return res.json({ errors });
            }

            if (!createGuardPerTeam(req, res)) return;
            if (!(await requireWithin(res, teamId, "sites"))) return;

            const copyFiles = b.copy_files !== false;
            const row = await StagingCopy.create(live, {
                domain,
                branch,
                isolatedUser: user,
                port,
                userId: Number(req.user?.userId),
                databaseIds: ids,
                copyFiles,
                protect: b.protect !== false,
                authUser: "staging",
                authPassword: "",
            });
            if (!row) {
                res.status(500);
                return res.json({ error: "Couldn't save the staging copy." });
            }

            await audit({
                userId: Number(req.user?.userId),
                teamId,
                serverId: live.server_id,
                event: "site.staging_created",
                level: "success",
                message: `A staging copy of ${live.domain} was started at ${domain}${ids.length ? `, with ${ids.length} database${ids.length === 1 ? "" : "s"}` : ""}.`,
                meta: { site_id: row.id, staging_of: live.id, branch, database_ids: ids, copy_files: copyFiles },
            });

            res.status(202);
            return res.json({ id: Number(row.id), server_id: Number(row.server_id), domain });
        }),
    );

    router.post(
        "/api/sites/:id/staging/refresh",
        admin(async (req, res) => {
            const copy = await teamCopy(req, res);
            if (!copy) return;
            const info = readInfo(copy.staging_info);
            const b = (req.body ?? {}) as Record<string, unknown>;
            const databases = b.databases === true && info.databases.length > 0;
            const files = b.files === true && info.copy_files;

            if (copy.status !== "ready") {
                res.status(409);
                return res.json({ error: "The copy isn't ready. Wait for it to finish, or try making it again." });
            }
            if (taskRunning(info)) {
                res.status(409);
                return res.json({ error: "A copy is already running. Wait for it to finish." });
            }
            if (!databases && !files) {
                res.status(422);
                return res.json({ error: "Choose the databases, the files, or both." });
            }
            const live = (await Site.find(Number(copy.staging_of))) as SiteRow | null;
            if (!live || Number(live.team_id) !== Number(copy.team_id)) {
                res.status(409);
                return res.json({ error: "The live site no longer exists, so there is nothing to copy from." });
            }
            if (!refreshGuard(req, res)) return;

            info.task = { kind: "refresh", state: "running", step: "queued", started_at: Date.now(), finished_at: 0, error: "" };
            await Site.update(copy.id, { staging_info: JSON.stringify(info) });
            await dispatch("CopyToStaging", { siteId: copy.id, kind: "refresh", databases, files });
            await audit({
                userId: Number(req.user?.userId),
                teamId: Number(copy.team_id),
                serverId: copy.server_id,
                event: "site.staging_refreshed",
                level: "warning",
                message: `The ${[databases ? "databases" : "", files ? "files" : ""].filter(Boolean).join(" and ")} of ${live.domain} are being copied to ${copy.domain} again.`,
                meta: { site_id: copy.id, databases, files },
            });
            res.status(202);
            return res.json({ task: taskView(info) });
        }),
    );

    router.post(
        "/api/sites/:id/staging/retry",
        admin(async (req, res) => {
            const copy = await teamCopy(req, res);
            if (!copy) return;
            const info = readInfo(copy.staging_info);
            if (copy.status !== "failed" || taskRunning(info)) {
                res.status(409);
                return res.json({ error: "Only a copy that failed to be made can be tried again." });
            }
            if (!refreshGuard(req, res)) return;
            info.task = { kind: "create", state: "running", step: "queued", started_at: Date.now(), finished_at: 0, error: "" };
            await Site.update(copy.id, { status: "pending", step: "pending", error: "", staging_info: JSON.stringify(info) });
            await dispatch("CopyToStaging", { siteId: copy.id, kind: "create" });
            res.status(202);
            return res.json({ task: taskView(info) });
        }),
    );

    router.put(
        "/api/sites/:id/staging/protection",
        admin(async (req, res) => {
            const copy = await teamCopy(req, res);
            if (!copy) return;
            if (copy.status !== "ready") {
                res.status(409);
                return res.json({ error: "The copy isn't ready yet." });
            }
            const b = (req.body ?? {}) as Record<string, unknown>;
            if (typeof b.protect !== "boolean") {
                res.status(422);
                return res.json({ error: "Say whether to ask for a password." });
            }
            const server = (await Server.find(copy.server_id)) as { id: number; team_id: number; ssh_user: string } | null;
            if (!server || Number(server.team_id) !== Number(copy.team_id)) {
                res.status(404);
                return res.json({ error: "Server not found." });
            }
            const info = readInfo(copy.staging_info);
            info.protect = b.protect;
            if (b.new_password === true) info.auth_password = CryptoService.encrypt(newAuthPassword());
            const problem = await StagingCopy.applyNginx(copy.id, info, server as never, copy.domain);
            if (problem) {
                res.status(502);
                return res.json({ error: problem });
            }
            await Site.update(copy.id, { staging_info: JSON.stringify(info) });
            await audit({
                userId: Number(req.user?.userId),
                teamId: Number(copy.team_id),
                serverId: copy.server_id,
                event: "site.staging_protection",
                level: "warning",
                message: info.protect
                    ? `${copy.domain} asks for a password${b.new_password === true ? " (a new one)" : ""}.`
                    : `${copy.domain} no longer asks for a password.`,
                meta: { site_id: copy.id, protect: info.protect },
            });
            return res.json({ protect: info.protect, auth_user: info.auth_user });
        }),
    );

    // The copy's environment next to the live site's, masked (services/EnvDiff.ts).
    router.get(
        "/api/sites/:id/staging/env",
        admin(async (req, res) => {
            const copy = await teamCopy(req, res);
            if (!copy) return;
            const live = (await Site.find(Number(copy.staging_of))) as SiteRow | null;
            if (!live || Number(live.team_id) !== Number(copy.team_id)) {
                res.status(409);
                return res.json({ error: "The live site no longer exists, so there is nothing to compare with." });
            }
            return res.json({ live_domain: live.domain, ...envDiff(decrypt(live.env_content), decrypt(copy.env_content)) });
        }),
    );

    router.get(
        "/api/sites/:id/staging/password",
        admin(async (req, res) => {
            const copy = await teamCopy(req, res);
            if (!copy) return;
            const info = readInfo(copy.staging_info);
            return res.json({ user: info.auth_user, password: decrypt(info.auth_password), protect: info.protect });
        }),
    );
}
