/**
 * Auto deploy: a push to a site's branch queues a deployment.
 *
 * TURNING IT ON (enable)
 *   A random secret is saved on the site (encrypted), then Flux adds a push
 *   webhook to the repository with the site's source control token:
 *     GitHub  POST /repos/:owner/:repo/hooks       (signs each delivery with the secret)
 *     GitLab  POST /projects/:path/hooks           (sends the secret back as X-Gitlab-Token)
 *   The token needs to be allowed to manage hooks (GitHub: admin:repo_hook or
 *   repo on a classic token, "Webhooks: write" on a fine-grained one; GitLab:
 *   api scope and Maintainer on the project). If it isn't, auto deploy is
 *   still on and the page shows the URL and secret to add the webhook by hand.
 *
 * TURNING IT OFF (disable)
 *   The webhook is removed from the repository (best effort: a hook that is
 *   already gone is fine) and the secret is forgotten, so old deliveries are
 *   refused even if the hook stays behind.
 *
 * A PUSH (handlePush, POST /api/webhooks/sites/:id, no sign-in)
 *   1. the signature (GitHub) or token (GitLab) must match the site's secret
 *   2. only push events for the site's repository and branch count; branch
 *      deletions, pings and other events are answered and ignored
 *   3. the site must be ready, deployable and on a team that isn't view only
 *   4. queued deploy for the site already: nothing to do, it pulls the newest
 *      commit when it starts. Running deploy: sites.auto_deploy_pending is set
 *      and the runner queues one more when it ends (SiteDeployer).
 *      Otherwise a deployment is queued, recorded as the person who turned
 *      auto deploy on, with triggered_by "push".
 *
 * Changing the site's repository or connection turns auto deploy off (the
 * hook belongs to the old repository); changing only the branch keeps it.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Site } from "../models/Site.js";
import { Deployment } from "../models/Deployment.js";
import { SourceProvider } from "../models/SourceProvider.js";
import { CryptoService } from "./CryptoService.js";
import { SiteDeployer, canDeploy, type DeployRow } from "./SiteDeployer.js";
import { accessFor } from "./EntitlementService.js";
import { audit } from "./RouteGuard.js";

export interface AutoDeploySite extends DeployRow {
    status: string;
    auto_deploy?: number | null;
    auto_deploy_user_id?: number | null;
    auto_deploy_pending?: number | null;
    auto_deploy_last_at?: string | null;
    webhook_secret?: string | null;
    webhook_id?: string | null;
}

export interface Connection {
    id: number;
    kind: string;
    token: string;
}

export interface AutoDeployState {
    enabled: boolean;
    /** Flux added the webhook itself. false: it has to be added by hand (url + secret). */
    registered: boolean;
    kind: string;
    branch: string;
    repository: string;
    webhook_url: string;
    last_push_at: string;
    /** Only for admins, and only while the webhook has to be added by hand. */
    secret?: string;
}

export interface WebhookAnswer {
    status: number;
    body: Record<string, unknown>;
}

export class AutoDeployError extends Error {
    constructor(message: string, public status = 422) {
        super(message);
    }
}

const s = (v: unknown) => String(v ?? "");
const API_TIMEOUT_MS = 15_000;

/** One push at a time per site, so two quick pushes can't both queue. */
const handling = new Set<number>();

export function appUrl(): string {
    return s(process.env.WEBHOOK_BASE_URL || process.env.APP_URL || "http://localhost:3000").replace(/\/+$/, "");
}

export function webhookUrl(siteId: number): string {
    return `${appUrl()}/api/webhooks/sites/${siteId}`;
}

export function decryptOrEmpty(value: unknown): string {
    if (!value) return "";
    try {
        return CryptoService.decrypt(s(value));
    } catch {
        return "";
    }
}

export async function connectionOf(site: { source_control_id?: unknown }): Promise<Connection | null> {
    const id = Number(site.source_control_id);
    if (!id) return null;
    const sc = (await SourceProvider.find(id)) as Connection | null;
    return sc && (sc.kind === "github" || sc.kind === "gitlab") ? sc : null;
}

/** Constant-time string compare that doesn't leak the length either. */
export function sameSecret(a: string, b: string): boolean {
    const ha = createHmac("sha256", "flux-compare").update(a).digest();
    const hb = createHmac("sha256", "flux-compare").update(b).digest();
    return timingSafeEqual(ha, hb) && a.length > 0;
}

// ---- GitHub / GitLab hooks API ----

export async function api(kind: string, token: string, method: string, path: string, body?: unknown) {
    const base = kind === "github" ? "https://api.github.com" : "https://gitlab.com/api/v4";
    const headers: Record<string, string> =
        kind === "github"
            ? {
                  Authorization: `Bearer ${token}`,
                  Accept: "application/vnd.github+json",
                  "X-GitHub-Api-Version": "2022-11-28",
                  "User-Agent": "tylix-deploy",
              }
            : { "PRIVATE-TOKEN": token };
    if (body !== undefined) headers["Content-Type"] = "application/json";

    const response = await fetch(base + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    let data: any = null;
    try {
        data = await response.json();
    } catch {
        data = null;
    }
    return { status: response.status, ok: response.ok, data };
}

export function apiError(kind: string, status: number, data: any): string {
    const name = kind === "github" ? "GitHub" : "GitLab";
    if (status === 401) return `${name} rejected the connection's token. Reconnect it under Source control.`;
    if (status === 403 || status === 404) {
        return kind === "github"
            ? "The token can't manage webhooks on this repository. It needs the admin:repo_hook (or repo) scope, or \"Webhooks: write\" on a fine-grained token, and admin access to the repository."
            : "The token can't manage webhooks on this project. It needs the api scope and the Maintainer role on the project.";
    }
    const detail =
        (Array.isArray(data?.errors) && data.errors.map((e: any) => e?.message || e?.code).filter(Boolean).join("; ")) ||
        (typeof data?.message === "string" && data.message) ||
        (data?.message && JSON.stringify(data.message)) ||
        (typeof data?.error === "string" && data.error) ||
        "";
    return `${name} refused the webhook (HTTP ${status})${detail ? `: ${detail}` : "."}`;
}

/** Adds a webhook for pushes (auto deploy) or pull / merge requests (Previews). Returns its id. */
export async function addHook(sc: Connection, repository: string, url: string, secret: string, events: "push" | "pull_request" = "push"): Promise<string> {
    const token = CryptoService.decrypt(sc.token);
    const r =
        sc.kind === "github"
            ? await api(sc.kind, token, "POST", `/repos/${repository}/hooks`, {
                  name: "web",
                  active: true,
                  events: [events],
                  config: { url, content_type: "json", secret, insecure_ssl: "0" },
              })
            : await api(sc.kind, token, "POST", `/projects/${encodeURIComponent(repository)}/hooks`, {
                  url,
                  token: secret,
                  push_events: events === "push",
                  merge_requests_events: events === "pull_request",
                  enable_ssl_verification: url.startsWith("https://"),
              });

    if (!r.ok || !r.data?.id) throw new AutoDeployError(apiError(sc.kind, r.status, r.data), 502);
    return s(r.data.id);
}

export async function removeHook(sc: Connection, repository: string, hookId: string): Promise<void> {
    if (!hookId || !repository) return;
    const token = CryptoService.decrypt(sc.token);
    const path =
        sc.kind === "github"
            ? `/repos/${repository}/hooks/${encodeURIComponent(hookId)}`
            : `/projects/${encodeURIComponent(repository)}/hooks/${encodeURIComponent(hookId)}`;
    const r = await api(sc.kind, token, "DELETE", path);
    if (!r.ok && r.status !== 404) throw new AutoDeployError(apiError(sc.kind, r.status, r.data), 502);
}

// ---- push payloads ----

interface Push {
    ref: string;
    repository: string;
    deleted: boolean;
    commit: string;
    message: string;
    pusher: string;
}

function readPush(kind: string, body: any): Push {
    if (kind === "github") {
        const head = body?.head_commit ?? {};
        return {
            ref: s(body?.ref),
            repository: s(body?.repository?.full_name),
            deleted: body?.deleted === true,
            commit: s(body?.after),
            message: s(head.message).split("\n")[0].slice(0, 200),
            pusher: s(body?.pusher?.name || body?.sender?.login),
        };
    }
    const commits = Array.isArray(body?.commits) ? body.commits : [];
    const last = commits[commits.length - 1] ?? {};
    return {
        ref: s(body?.ref),
        repository: s(body?.project?.path_with_namespace),
        deleted: /^0+$/.test(s(body?.after)),
        commit: s(body?.after),
        message: s(last.title || last.message).split("\n")[0].slice(0, 200),
        pusher: s(body?.user_username || body?.user_name),
    };
}

const ignored = (reason: string): WebhookAnswer => ({ status: 202, body: { ok: true, deployed: false, reason } });

export const AutoDeploy = {
    /** What the site page shows. The secret is only included when asked for (admins). */
    async state(site: AutoDeploySite, withSecret: boolean): Promise<AutoDeployState> {
        const sc = await connectionOf(site);
        const enabled = Number(site.auto_deploy) === 1;
        const registered = enabled && s(site.webhook_id) !== "";
        const state: AutoDeployState = {
            enabled,
            registered,
            kind: sc?.kind ?? "",
            branch: s(site.branch),
            repository: s(site.repository),
            webhook_url: webhookUrl(site.id),
            last_push_at: s(site.auto_deploy_last_at),
        };
        if (withSecret && enabled && !registered) state.secret = decryptOrEmpty(site.webhook_secret);
        return state;
    },

    /**
     * Turns auto deploy on. Returns the new state plus `warning` when the
     * webhook couldn't be added automatically (auto deploy is on regardless).
     */
    async enable(site: AutoDeploySite, userId: number): Promise<{ state: AutoDeployState; warning: string }> {
        if (site.status !== "ready") throw new AutoDeployError("The site must be ready before auto deploy can be turned on.", 409);
        if (!canDeploy(site)) throw new AutoDeployError("Connect a repository first: auto deploy deploys pushes to it.");
        const sc = await connectionOf(site);
        if (!sc) throw new AutoDeployError("Auto deploy works with GitHub and GitLab repositories only.");

        // Already on with a hook in place: nothing to do.
        if (Number(site.auto_deploy) === 1 && s(site.webhook_id) && site.webhook_secret) {
            return { state: await AutoDeploy.state(site, true), warning: "" };
        }

        const secret = randomBytes(32).toString("hex");
        let hookId = "";
        let warning = "";
        try {
            hookId = await addHook(sc, s(site.repository), webhookUrl(site.id), secret);
        } catch (err) {
            warning =
                err instanceof AutoDeployError
                    ? err.message
                    : `Couldn't reach ${sc.kind === "github" ? "GitHub" : "GitLab"} to add the webhook.`;
            if (!(err instanceof AutoDeployError)) console.error("[auto-deploy] add hook:", err);
        }

        await Site.update(site.id, {
            auto_deploy: 1,
            auto_deploy_user_id: userId,
            auto_deploy_pending: 0,
            webhook_secret: CryptoService.encrypt(secret),
            webhook_id: hookId,
        });

        const fresh = (await Site.find(site.id)) as AutoDeploySite;
        return { state: await AutoDeploy.state(fresh, true), warning };
    },

    /** Turns auto deploy off and removes the webhook. Returns a warning when the hook couldn't be removed. */
    async disable(site: AutoDeploySite): Promise<string> {
        let warning = "";
        const hookId = s(site.webhook_id);
        if (hookId) {
            const sc = await connectionOf(site);
            try {
                if (sc) await removeHook(sc, s(site.repository), hookId);
            } catch (err) {
                warning = `Auto deploy is off, but the webhook is still on the repository (${
                    err instanceof AutoDeployError ? err.message : "couldn't reach the provider"
                }). Flux ignores it; you can delete it in the repository's settings.`;
                if (!(err instanceof AutoDeployError)) console.error("[auto-deploy] remove hook:", err);
            }
        }

        await Site.update(site.id, {
            auto_deploy: 0,
            auto_deploy_pending: 0,
            webhook_secret: null,
            webhook_id: null,
        });
        return warning;
    },

    /** For SiteDestroyer and repository changes: turn it off, never throw. */
    async disableQuietly(site: AutoDeploySite): Promise<void> {
        if (Number(site.auto_deploy) !== 1 && !site.webhook_id) return;
        try {
            const warning = await AutoDeploy.disable(site);
            if (warning) console.warn(`[auto-deploy] site ${site.id}: ${warning}`);
        } catch (err) {
            console.error(`[auto-deploy] couldn't turn auto deploy off for site ${site.id}:`, err);
        }
    },

    /** POST /api/webhooks/sites/:id. Never throws. */
    async handlePush(siteId: number, headers: Record<string, unknown>, raw: string, body: unknown): Promise<WebhookAnswer> {
        const notFound: WebhookAnswer = { status: 404, body: { error: "Not found." } };
        if (!Number.isInteger(siteId) || siteId <= 0) return notFound;

        const site = (await Site.find(siteId)) as AutoDeploySite | null;
        if (!site || Number(site.auto_deploy) !== 1) return notFound;

        const secret = decryptOrEmpty(site.webhook_secret);
        if (!secret) return notFound;

        const sc = await connectionOf(site);
        if (!sc) return notFound;

        const header = (name: string) => s(headers[name]);

        // ---- 1. prove it came from the repository's provider ----
        let event = "";
        if (sc.kind === "github") {
            const signature = header("x-hub-signature-256");
            const expected = "sha256=" + createHmac("sha256", secret).update(raw, "utf8").digest("hex");
            if (!signature || !sameSecret(signature, expected)) {
                return { status: 401, body: { error: "Bad signature." } };
            }
            event = header("x-github-event");
            if (event === "ping") return { status: 200, body: { ok: true, pong: true } };
            if (event !== "push") return ignored(`Only push events deploy (got ${event || "none"}).`);
        } else {
            if (!sameSecret(header("x-gitlab-token"), secret)) {
                return { status: 401, body: { error: "Bad token." } };
            }
            event = header("x-gitlab-event");
            if (event !== "Push Hook") return ignored(`Only push events deploy (got ${event || "none"}).`);
        }

        // ---- 2. is it a push to what this site deploys? ----
        const push = readPush(sc.kind, body);
        if (push.repository.toLowerCase() !== s(site.repository).toLowerCase()) {
            return ignored(`This site deploys ${site.repository}, not ${push.repository || "an unknown repository"}.`);
        }
        if (push.ref !== `refs/heads/${s(site.branch)}`) {
            return ignored(`This site deploys the ${site.branch} branch, not ${push.ref.replace(/^refs\/heads\//, "") || "this ref"}.`);
        }
        if (push.deleted) return ignored("The branch was deleted.");

        // ---- 3. can it deploy right now? ----
        if (site.status !== "ready") return ignored("The site isn't ready.");
        if (!canDeploy(site)) return ignored("The site has no repository to deploy from.");
        if (site.team_id && (await accessFor(Number(site.team_id))).locked) {
            return ignored("The team is view only until the subscription is paid.");
        }

        // ---- 4. queue it ----
        if (handling.has(site.id)) return ignored("Another push for this site is being handled; it will deploy the newest commit.");
        handling.add(site.id);
        try {
            const now = new Date().toISOString();
            const userId = Number(site.auto_deploy_user_id) || Number(site.user_id);
            const short = push.commit.slice(0, 7);
            const what = `${short || "a push"}${push.message ? ` (${push.message})` : ""}${push.pusher ? ` by ${push.pusher}` : ""}`;

            await SiteDeployer.sweepStale();
            const rows = (await Deployment.query()
                .select("status")
                .where("site_id", site.id)
                .whereIn("status", ["queued", "deploying"])
                .get()) as unknown as { status: string }[];

            if (rows.some((d) => d.status === "queued")) {
                await Site.update(site.id, { auto_deploy_last_at: now });
                return { status: 202, body: { ok: true, deployed: false, reason: "A deployment is already queued; it will pull this commit." } };
            }

            if (rows.some((d) => d.status === "deploying")) {
                await Site.update(site.id, { auto_deploy_last_at: now, auto_deploy_pending: 1 });
                await audit({
                    userId,
                    teamId: Number(site.team_id),
                    serverId: site.server_id,
                    event: "site.auto_deploy_deferred",
                    level: "info",
                    message: `Push ${what} to ${site.branch} will deploy ${site.domain} after the running deployment.`,
                    meta: { site_id: site.id, commit: push.commit, branch: site.branch },
                });
                return { status: 202, body: { ok: true, deployed: false, reason: "A deployment is running; this push deploys right after it." } };
            }

            await Site.update(site.id, { auto_deploy_last_at: now, auto_deploy_pending: 0 });
            const queued = await SiteDeployer.enqueue(site.id, userId, "push");
            if (!queued) return { status: 500, body: { error: "Couldn't queue the deployment." } };

            await audit({
                userId,
                teamId: Number(site.team_id),
                serverId: site.server_id,
                event: "site.deploy_started",
                message: `Push ${what} to ${site.branch} queued a deployment of ${site.domain}.`,
                meta: { site_id: site.id, deployment_id: queued.id, branch: s(site.branch), commit: push.commit, trigger: "push" },
            });

            return { status: 202, body: { ok: true, deployed: true, deployment_id: queued.id } };
        } finally {
            handling.delete(site.id);
        }
    },
};
