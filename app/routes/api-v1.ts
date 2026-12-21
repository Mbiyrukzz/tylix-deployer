/**
 * The public API, for API keys (services/ApiKeys.ts): deploy from CI or a
 * script. Send the key as "Authorization: Bearer flux_...". A browser session
 * doesn't work here, and a key doesn't work anywhere else.
 *
 * :site is a site's id or its domain (a domain on two servers of the team
 * answers 409: use the id). A site the key wasn't given answers 404, like one
 * that doesn't exist.
 *
 * GET  /api/v1/me                                         the key, its team and what it may do
 * GET  /api/v1/sites                                      the sites the key can see
 * GET  /api/v1/sites/:site                                one site and its latest deployment
 * POST /api/v1/sites/:site/deploy                         can_deploy: queue a deployment of the
 *                                                         branch's newest commit. 202 with the
 *                                                         deployment. One already queued is reused
 *                                                         (it pulls the newest commit when it
 *                                                         starts); one running gets a new one
 *                                                         queued behind it.
 * GET  /api/v1/sites/:site/deployments                    the latest deployments (?limit=1-50, default 10)
 * GET  /api/v1/sites/:site/deployments/:deploymentId      one deployment; ?log=1 adds the log
 *                                                         (can_read_logs only)
 * POST /api/v1/sites/:site/deployments/:deploymentId/cancel   can_deploy: stop it
 *
 * Errors are { error, code }. Writes answer 402 while the team is view only.
 */

import type { Router, TylixRequest, TylixResponse } from "@tylix/core";
import { Site } from "../models/Site.js";
import { Server } from "../models/Server.js";
import { Team } from "../models/Team.js";
import { Deployment } from "../models/Deployment.js";
import { SourceProvider } from "../models/SourceProvider.js";
import { SiteController } from "../controllers/SiteController.js";
import { SiteDeployer, canDeploy } from "../services/SiteDeployer.js";
import { queuedIds } from "../services/DeployState.js";
import { DeployLog } from "../services/DeployLog.js";
import { commitUrl } from "../services/CommitLinks.js";
import { requireActive } from "../services/EntitlementService.js";
import { audit } from "../services/RouteGuard.js";
import { requireTeam } from "../services/TeamScope.js";
import { allowsSite, apiAuth, canDeployWith, canReadLogsWith, keyOf, siteIdsOf } from "../services/ApiKeys.js";

type Handler = Parameters<Router["get"]>[1];

interface SiteRow {
    id: number;
    team_id: number;
    server_id: number;
    source_control_id: number;
    type: string;
    domain: string;
    repository: string;
    branch: string;
    status: string;
    deploy_status: string;
    deployed_at: string;
    ssl_status: string;
    zero_downtime: number;
    staging_of?: number | null;
    [key: string]: unknown;
}

interface DeploymentRow {
    id: number;
    site_id: number;
    status: string;
    triggered_by: string | null;
    branch: string;
    commit_sha: string;
    commit_message: string;
    queued_at: string;
    started_at: string;
    finished_at: string;
    cancel_requested: number;
    log?: string;
    [key: string]: unknown;
}

const s = (v: unknown) => String(v ?? "");
const APP_URL = () => s(process.env.APP_URL).replace(/\/+$/, "");
const controller = new SiteController();

const DEPLOYMENT_COLUMNS = [
    "id", "site_id", "status", "triggered_by", "branch", "commit_sha", "commit_message",
    "queued_at", "started_at", "finished_at", "cancel_requested",
];

function fail(res: TylixResponse, status: number, error: string, code: string) {
    res.status(status);
    return res.json({ error, code });
}

function publicSite(site: SiteRow, serverName = "") {
    return {
        id: Number(site.id),
        domain: site.domain,
        url: `${s(site.ssl_status) === "active" ? "https" : "http"}://${site.domain}`,
        server_id: Number(site.server_id),
        server_name: serverName,
        type: site.type,
        repository: s(site.repository),
        branch: s(site.branch),
        status: site.status,
        deploy_status: s(site.deploy_status) || "idle",
        deployed_at: s(site.deployed_at) || null,
        zero_downtime: Number(site.zero_downtime) === 1,
        staging_of: Number(site.staging_of) || null,
        page_url: APP_URL() ? `${APP_URL()}/servers/${site.server_id}/sites/${site.id}` : null,
    };
}

async function sourceKind(site: SiteRow): Promise<string> {
    if (!Number(site.source_control_id)) return "";
    const sc = (await SourceProvider.find(site.source_control_id)) as { kind?: string } | null;
    return s(sc?.kind);
}

function publicDeployment(d: DeploymentRow, site: SiteRow, kind: string, position = 0) {
    const finished = d.status === "success" || d.status === "failed" || d.status === "cancelled";
    return {
        id: Number(d.id),
        site_id: Number(d.site_id),
        status: d.status,
        finished,
        success: d.status === "success",
        triggered_by: s(d.triggered_by) || "manual",
        branch: s(d.branch),
        commit: s(d.commit_sha) || null,
        commit_message: s(d.commit_message) || null,
        commit_url: s(d.commit_sha) ? commitUrl(s(site.repository), kind, s(d.commit_sha)) || null : null,
        queue_position: d.status === "queued" ? position : 0,
        cancelling: Number(d.cancel_requested) === 1 && !finished,
        queued_at: s(d.queued_at) || null,
        started_at: s(d.started_at) || null,
        finished_at: s(d.finished_at) || null,
        status_url: `/api/v1/sites/${site.id}/deployments/${d.id}`,
        page_url: APP_URL() ? `${APP_URL()}/servers/${site.server_id}/sites/${site.id}/deploy` : null,
    };
}

async function positionOf(d: DeploymentRow): Promise<number> {
    return d.status === "queued" ? (await queuedIds()).indexOf(Number(d.id)) + 1 : 0;
}

/**
 * The site in :id (an id or a domain), on the key's team and among its sites.
 * Answers 404 or 409 itself and returns null.
 */
async function siteFor(req: TylixRequest, res: TylixResponse): Promise<SiteRow | null> {
    const teamId = requireTeam(req, res);
    if (!teamId) return null;
    const key = keyOf(req);
    const ref = s(req.params.id).trim().toLowerCase();

    let rows: SiteRow[] = [];
    if (/^\d{1,12}$/.test(ref)) {
        const row = (await Site.find(Number(ref))) as SiteRow | null;
        rows = row ? [row] : [];
    } else if (/^[a-z0-9.-]{1,253}$/.test(ref)) {
        rows = (await Site.query().where("team_id", teamId).where("domain", ref).get()) as unknown as SiteRow[];
    }
    rows = rows.filter((r) => Number(r.team_id) === teamId && r.status !== "deleting" && allowsSite(key, r.id));

    if (rows.length === 0) {
        fail(res, 404, "Site not found, or this API key can't use it.", "SITE_NOT_FOUND");
        return null;
    }
    if (rows.length > 1) {
        fail(res, 409, `${ref} is on more than one server. Use the site's id instead: ${rows.map((r) => r.id).join(" or ")}.`, "AMBIGUOUS_SITE");
        return null;
    }
    return rows[0];
}

async function deploymentFor(req: TylixRequest, res: TylixResponse, site: SiteRow, withLog = false): Promise<DeploymentRow | null> {
    const id = Number(req.params.deploymentId);
    const row = Number.isInteger(id) && id > 0
        ? ((await Deployment.query().select(withLog ? [...DEPLOYMENT_COLUMNS, "log"] : DEPLOYMENT_COLUMNS).where("id", id).first()) as unknown as DeploymentRow | null)
        : null;
    if (!row || Number(row.site_id) !== Number(site.id)) {
        fail(res, 404, "Deployment not found.", "DEPLOYMENT_NOT_FOUND");
        return null;
    }
    return row;
}

export async function routes(router: Router, _context: { auth: (handler: Handler) => Handler }) {
    router.get(
        "/api/v1/me",
        apiAuth(async (req, res) => {
            const teamId = requireTeam(req, res);
            if (!teamId) return;
            const key = keyOf(req);
            const team = (await Team.find(teamId)) as { id: number; name: string } | null;
            return res.json({
                key: {
                    id: Number(key.id),
                    name: key.name,
                    prefix: key.prefix,
                    can_deploy: canDeployWith(key),
                    can_read_logs: canReadLogsWith(key),
                    site_ids: siteIdsOf(key),
                    expires_at: key.expires_at ? new Date(Number(key.expires_at)).toISOString() : null,
                },
                team: team ? { id: Number(team.id), name: team.name } : { id: teamId, name: "" },
            });
        }),
    );

    router.get(
        "/api/v1/sites",
        apiAuth(async (req, res) => {
            const teamId = requireTeam(req, res);
            if (!teamId) return;
            const key = keyOf(req);
            const rows = ((await Site.forTeam(teamId)) as unknown as SiteRow[]).filter((r) => r.status !== "deleting" && allowsSite(key, r.id));
            const servers = (await Server.query().select("id", "name").where("team_id", teamId).get()) as unknown as { id: number; name: string }[];
            const nameOf = new Map(servers.map((x) => [Number(x.id), s(x.name)]));
            return res.json({ data: rows.map((r) => publicSite(r, nameOf.get(Number(r.server_id)) ?? "")) });
        }),
    );

    router.get(
        "/api/v1/sites/:id",
        apiAuth(async (req, res) => {
            const site = await siteFor(req, res);
            if (!site) return;
            const server = (await Server.find(site.server_id)) as { name?: string } | null;
            const latest = (await Deployment.query().select(DEPLOYMENT_COLUMNS).where("site_id", site.id).orderBy("id", "DESC").first()) as unknown as DeploymentRow | null;
            const kind = latest ? await sourceKind(site) : "";
            return res.json({
                ...publicSite(site, s(server?.name)),
                latest_deployment: latest ? publicDeployment(latest, site, kind, await positionOf(latest)) : null,
            });
        }),
    );

    router.post(
        "/api/v1/sites/:id/deploy",
        apiAuth(async (req, res) => {
            const site = await siteFor(req, res);
            if (!site) return;
            const key = keyOf(req);
            if (!canDeployWith(key)) return fail(res, 403, `The API key "${key.name}" can't deploy. Make a key with "Deploy" ticked.`, "CANNOT_DEPLOY");
            if (!(await requireActive(res, Number(site.team_id)))) return;
            if (site.status !== "ready") return fail(res, 409, "The site isn't ready yet. Wait for it to finish creating.", "SITE_NOT_READY");
            if (!canDeploy(site as never)) return fail(res, 422, "This site has no repository to deploy from.", "NO_REPOSITORY");

            // Settle deployments whose process died, so a dead one never blocks.
            await SiteDeployer.sweepStale();
            const kind = await sourceKind(site);

            const waiting = (await Deployment.query().select(DEPLOYMENT_COLUMNS).where("site_id", site.id).where("status", "queued").orderBy("id", "ASC").first()) as unknown as DeploymentRow | null;
            if (waiting) {
                res.status(202);
                return res.json({
                    reused: true,
                    message: "A deployment was already waiting to start. It pulls the newest commit when it starts, so it was kept.",
                    deployment: publicDeployment(waiting, site, kind, await positionOf(waiting)),
                });
            }

            const queued = (await SiteDeployer.enqueue(site.id, Number(key.user_id), "api", null, { apiKeyId: Number(key.id) })) as unknown as DeploymentRow | null;
            if (!queued) return fail(res, 500, "Couldn't queue the deployment.", "QUEUE_FAILED");

            await audit({
                userId: Number(key.user_id),
                teamId: Number(site.team_id),
                serverId: site.server_id,
                event: "site.deploy_started",
                message: `API key "${key.name}" queued a deployment of ${site.domain}.`,
                meta: { site_id: site.id, deployment_id: queued.id, branch: s(site.branch), trigger: "api", api_key_id: key.id },
            });

            const row = ((await Deployment.query().select(DEPLOYMENT_COLUMNS).where("id", queued.id).first()) as unknown as DeploymentRow | null) ?? queued;
            res.status(202);
            return res.json({ reused: false, message: "Deployment queued.", deployment: publicDeployment(row, site, kind, await positionOf(row)) });
        }),
    );

    router.get(
        "/api/v1/sites/:id/deployments",
        apiAuth(async (req, res) => {
            const site = await siteFor(req, res);
            if (!site) return;
            const limit = Math.min(50, Math.max(1, Math.trunc(Number((req.query as Record<string, unknown> | undefined)?.limit)) || 10));
            const rows = (await Deployment.query().select(DEPLOYMENT_COLUMNS).where("site_id", site.id).orderBy("id", "DESC").limit(limit).get()) as unknown as DeploymentRow[];
            const kind = await sourceKind(site);
            const queue = rows.some((d) => d.status === "queued") ? await queuedIds() : [];
            return res.json({ data: rows.map((d) => publicDeployment(d, site, kind, queue.indexOf(Number(d.id)) + 1)) });
        }),
    );

    router.get(
        "/api/v1/sites/:id/deployments/:deploymentId",
        apiAuth(async (req, res) => {
            const site = await siteFor(req, res);
            if (!site) return;
            const key = keyOf(req);
            const wantLog = ["1", "true", "yes"].includes(s((req.query as Record<string, unknown> | undefined)?.log).toLowerCase());
            if (wantLog && !canReadLogsWith(key)) {
                return fail(res, 403, `The API key "${key.name}" can't read deploy logs. Make a key with "Read deploy logs" ticked.`, "CANNOT_READ_LOGS");
            }
            const row = await deploymentFor(req, res, site, wantLog);
            if (!row) return;
            const body: Record<string, unknown> = publicDeployment(row, site, await sourceKind(site), await positionOf(row));
            if (wantLog) {
                // A running deployment's log is in its streamed chunks; a finished one has it on its row.
                body.log = await DeployLog.forDeployment(row as never, row.status === "deploying" ? s(site.deploy_log) : "");
            }
            return res.json(body);
        }),
    );

    router.post(
        "/api/v1/sites/:id/deployments/:deploymentId/cancel",
        apiAuth(async (req, res) => {
            const site = await siteFor(req, res);
            if (!site) return;
            const key = keyOf(req);
            if (!canDeployWith(key)) return fail(res, 403, `The API key "${key.name}" can't cancel deployments. Make a key with "Deploy" ticked.`, "CANNOT_DEPLOY");
            const row = await deploymentFor(req, res, site);
            if (!row) return;
            // The same rules as the Cancel button. It reads the site from the id.
            (req.params as Record<string, string>).id = String(site.id);
            return controller.cancelDeployment(req, res);
        }),
    );
}
