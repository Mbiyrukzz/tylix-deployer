/**
 * Preview deployments of a site (services/Previews.ts). Team-scoped: a site on
 * another team answers 404. Any member can look; changes need the admin role
 * and answer 402 while the team is view only.
 *
 * GET  /api/sites/:id/previews            settings, the webhook, the site's previews
 * PUT  /api/sites/:id/previews            admin: { enabled, base_domain, database_ids, copy_files,
 *                                         protect, https, ssl_email, max, comment, new_password? }.
 *                                         Turning previews on adds the webhook; off removes it and
 *                                         deletes the previews.
 * GET  /api/sites/:id/previews/password   admin: { user, password } shared by the previews
 * POST /api/webhooks/previews/:id         GitHub / GitLab call this. No sign-in: the HMAC
 *                                         signature (GitHub) or token (GitLab) is the proof.
 */

import type { Router, TylixRequest, TylixResponse } from "@tylix/core";
import { Site } from "../models/Site.js";
import { Server } from "../models/Server.js";
import { User } from "../models/User.js";
import { latestDeployments } from "../services/LatestDeployments.js";
import { withBillingLock } from "../services/BillingLock.js";
import { audit, createGuard } from "../services/RouteGuard.js";
import { hasRole, requireRole, requireTeam } from "../services/TeamScope.js";
import { AutoDeployError, connectionOf, decryptOrEmpty } from "../services/AutoDeploy.js";
import { StagingCopy, readInfo, unsupportedReason } from "../services/StagingCopy.js";
import {
    MAX_PREVIEWS_CAP,
    Previews,
    previewDomain,
    previewWebhookUrl,
    readSettings,
    readSettingsInput,
    suggestBase,
    type PreviewSettings,
} from "../services/Previews.js";

type Handler = Parameters<Router["get"]>[1];

interface SiteRow {
    id: number;
    user_id: number;
    team_id: number;
    server_id: number;
    source_control_id: number;
    type: string;
    domain: string;
    status: string;
    repository: string;
    branch: string;
    env_content: string;
    origin: string | null;
    staging_of: number | null;
    preview_number: number | null;
    preview_settings: string | null;
    ssl_mode: string;
    ssl_status: string;
    deploy_status: string;
    [key: string]: unknown;
}

const s = (v: unknown) => String(v ?? "");
const saveGuard = createGuard({ max: 30, windowMs: 60 * 60_000, scope: "user", what: "preview settings changes" });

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

/** The site's ready staging copies (not previews): previews may copy their data from one. */
async function stagingChoices(site: SiteRow): Promise<{ id: number; domain: string }[]> {
    const rows = (await Site.query()
        .select("id", "domain", "status")
        .where("staging_of", site.id)
        .where("team_id", Number(site.team_id))
        .whereNull("preview_number")
        .get()) as unknown as { id: number; domain: string; status: string }[];
    return rows.filter((r) => r.status === "ready").map((r) => ({ id: Number(r.id), domain: r.domain }));
}

/** Why previews can't be turned on for this site, or "". */
async function reasonFor(site: SiteRow): Promise<string> {
    if (Number(site.staging_of)) return "This is a copy of another site. Turn previews on for the live site.";
    const reason = unsupportedReason(site);
    if (reason) return reason;
    const sc = await connectionOf(site);
    if (!sc) return "Previews work with GitHub and GitLab repositories. Connect the site to one under Source control.";
    return "";
}

async function view(req: TylixRequest, site: SiteRow, settings: PreviewSettings) {
    const canEdit = hasRole(req, "admin");
    const sc = await connectionOf(site);
    const server = (await Server.find(site.server_id)) as { host: string } | null;
    const user = canEdit ? ((await User.find(Number(req.user?.userId))) as { email: string } | null) : null;
    const rows = (await Site.query()
        .select("id", "server_id", "domain", "status", "branch", "staging_info", "preview_number", "deploy_status", "ssl_mode", "ssl_status")
        .where("staging_of", site.id)
        .where("team_id", Number(site.team_id))
        .whereNotNull("preview_number")
        .orderBy("preview_number", "DESC")
        .get()) as unknown as SiteRow[];

    // The latest deployment of every preview in one query.
    const latestBySite = await latestDeployments(rows.map((r) => Number(r.id)), ["status", "commit_sha", "finished_at"]);
    const previews = [];
    for (const row of rows) {
        const meta = readInfo(row.staging_info).preview;
        const latest = (latestBySite.get(Number(row.id)) ?? null) as { id: number; status: string; commit_sha: string; finished_at: string } | null;
        previews.push({
            id: Number(row.id),
            server_id: Number(row.server_id),
            number: Number(row.preview_number),
            title: meta?.title ?? "",
            url: meta?.url ?? "",
            author: meta?.author ?? "",
            branch: row.branch,
            domain: row.domain,
            address: `${row.ssl_status === "active" ? "https" : "http"}://${row.domain}`,
            status: row.status,
            closing: Boolean(meta?.closed_at) || row.status === "deleting",
            deployment: latest ? { id: Number(latest.id), status: latest.status, commit: s(latest.commit_sha).slice(0, 7), finished_at: s(latest.finished_at) } : null,
        });
    }

    const registered = settings.enabled && settings.webhook_id !== "";
    return {
        can_edit: canEdit,
        reason: await reasonFor(site),
        kind: sc?.kind ?? "",
        repository: site.repository,
        branch: site.branch,
        server_ip: server?.host ?? "",
        max_cap: MAX_PREVIEWS_CAP,
        settings: {
            enabled: settings.enabled,
            base_domain: settings.base_domain || suggestBase(site.domain),
            database_ids: settings.database_ids,
            copy_from: settings.copy_from,
            copy_files: settings.copy_files,
            protect: settings.protect,
            https: settings.https,
            ssl_email: settings.ssl_email || user?.email || "",
            max: settings.max,
            comment: settings.comment,
        },
        example_domain: previewDomain(12, settings.base_domain || suggestBase(site.domain)),
        webhook: {
            url: previewWebhookUrl(site.id),
            registered,
            // Only while it has to be added by hand.
            ...(canEdit && settings.enabled && !registered ? { secret: decryptOrEmpty(settings.webhook_secret) } : {}),
        },
        previews,
        databases: await StagingCopy.databasesFor(site),
        staging_copies: await stagingChoices(site),
    };
}

/**
 * Gives the site's ready, open previews the shared password settings, in the
 * background (one nginx reload each). Returns how many are being updated.
 */
async function applyProtection(site: SiteRow, settings: PreviewSettings): Promise<number> {
    const server = (await Server.find(site.server_id)) as { id: number; team_id: number; ssh_user: string } | null;
    if (!server || Number(server.team_id) !== Number(site.team_id)) return 0;
    const rows = (await Site.query().select("id", "domain", "status", "staging_info").where("staging_of", site.id).whereNotNull("preview_number").get()) as unknown as SiteRow[];
    const ready = rows.filter((r) => r.status === "ready" && !readInfo(r.staging_info).preview?.closed_at);
    void (async () => {
        for (const row of ready) {
            try {
                const info = readInfo(row.staging_info);
                info.protect = settings.protect;
                info.auth_password = settings.auth_password;
                const problem = await StagingCopy.applyNginx(row.id, info, server as never, row.domain);
                if (problem) console.warn(`[previews] ${row.domain}: ${problem}`);
                else {
                    const fresh = (await Site.find(row.id)) as SiteRow | null;
                    const now = readInfo(fresh?.staging_info);
                    await Site.update(row.id, { staging_info: JSON.stringify({ ...now, protect: info.protect, auth_password: info.auth_password }) });
                }
            } catch (err) {
                console.error(`[previews] couldn't update the password of ${row.domain}:`, err);
            }
        }
    })();
    return ready.length;
}

export async function routes(router: Router, { auth: baseAuth }: { auth: (handler: Handler) => Handler }) {
    const auth = withBillingLock(baseAuth);
    const admin = (handler: Handler): Handler =>
        auth(async (req, res, next) => {
            if (!requireRole(req as never, res as never, "admin")) return;
            return handler(req, res, next);
        });

    /** One change at a time per site (adding and removing webhooks). */
    const busy = new Set<number>();

    router.get(
        "/api/sites/:id/previews",
        auth(async (req, res) => {
            const site = await teamSite(req, res);
            if (!site) return;
            return res.json(await view(req, site, readSettings(site.preview_settings)));
        }),
    );

    router.put(
        "/api/sites/:id/previews",
        admin(async (req, res) => {
            const site = await teamSite(req, res);
            if (!site) return;
            const current = readSettings(site.preview_settings);
            const body = (req.body ?? {}) as Record<string, unknown>;

            const dbIds = new Set((await StagingCopy.databasesFor(site)).map((d) => d.id));
            const stagingIds = new Set((await stagingChoices(site)).map((c) => c.id));
            const input = readSettingsInput(body, current, dbIds, stagingIds);
            if (input.errors) {
                res.status(422);
                return res.json({ errors: input.errors });
            }
            let next = input.value;

            if (next.enabled) {
                const reason = await reasonFor(site);
                if (reason) {
                    res.status(422);
                    return res.json({ error: reason });
                }
            }
            if (busy.has(site.id)) {
                res.status(409);
                return res.json({ error: "The preview settings are already being changed." });
            }
            if (!saveGuard(req, res)) return;

            busy.add(site.id);
            try {
                let warning = "";
                let closing = 0;
                const userId = Number(req.user?.userId);
                if (next.enabled) {
                    const turnedOn = await Previews.enable(site as never, next, current.enabled && current.user_id ? current.user_id : userId);
                    next = turnedOn.settings;
                    warning = turnedOn.warning;
                } else if (current.enabled || current.webhook_id) {
                    const turnedOff = await Previews.disable(site as never, next);
                    next = turnedOff.settings;
                    warning = turnedOff.warning;
                    closing = turnedOff.closing;
                }
                await Site.update(site.id, { preview_settings: JSON.stringify(next) });

                // A new password, or the password turned on or off: the open previews follow.
                let updating = 0;
                if (next.enabled && (next.protect !== current.protect || next.auth_password !== current.auth_password)) {
                    updating = await applyProtection(site, next);
                }

                const changed = current.enabled !== next.enabled;
                await audit({
                    userId,
                    teamId: Number(site.team_id),
                    serverId: site.server_id,
                    event: changed ? (next.enabled ? "site.previews_enabled" : "site.previews_disabled") : "site.previews_updated",
                    level: changed && !next.enabled ? "warning" : "info",
                    message: changed
                        ? next.enabled
                            ? `Preview deployments turned on for ${site.domain} at *.${next.base_domain}.`
                            : `Preview deployments turned off for ${site.domain}${closing ? `; ${closing} preview${closing === 1 ? " is" : "s are"} being deleted` : ""}.`
                        : `Preview settings of ${site.domain} changed.`,
                    meta: { site_id: site.id, base_domain: next.base_domain, database_ids: next.database_ids, protect: next.protect, https: next.https, max: next.max, new_password: body.new_password === true },
                });

                const fresh = ((await Site.find(site.id)) as SiteRow | null) ?? site;
                return res.json({ ...(await view(req, fresh, next)), warning, closing, updating });
            } catch (error) {
                if (error instanceof AutoDeployError) {
                    res.status(error.status);
                    return res.json({ error: error.message });
                }
                console.error("[previews] settings:", error);
                res.status(500);
                return res.json({ error: "Couldn't save the preview settings." });
            } finally {
                busy.delete(site.id);
            }
        }),
    );

    router.get(
        "/api/sites/:id/previews/password",
        admin(async (req, res) => {
            const site = await teamSite(req, res);
            if (!site) return;
            const settings = readSettings(site.preview_settings);
            return res.json({ user: "preview", password: decryptOrEmpty(settings.auth_password), protect: settings.protect });
        }),
    );

    // GitHub / GitLab call this. No auth: the signature is the proof.
    router.post("/api/webhooks/previews/:id", (async (req: any, res: any) => {
        try {
            const raw: string = req.rawBody ? String(req.rawBody) : "";
            const answer = await Previews.handle(Number(req.params?.id), req.headers ?? {}, raw, req.body);
            return res.status(answer.status).json(answer.body);
        } catch (error) {
            console.error("[previews] webhook:", error);
            // 500 makes GitHub / GitLab show the delivery as failed (and lets it be redelivered).
            return res.status(500).json({ error: "Failed." });
        }
    }) as Handler);
}
