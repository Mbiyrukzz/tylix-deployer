/**
 * Preview deployments: each pull request (GitHub) or merge request (GitLab)
 * gets its own copy of the site at pr-<number>.<base domain>, made fresh when
 * it is opened, deployed again on every push, and deleted when it is closed
 * or merged. A comment on the request shows the address and how the last
 * deploy went, and is kept up to date.
 *
 * A preview is a staging copy (services/StagingCopy.ts) with
 * sites.preview_number set: same server, its own unix user, folder, nginx
 * site and copies of the chosen databases ("<name>_pr12"), hidden from
 * search engines and, by default, behind one password shared by the site's
 * previews. Everything about staging copies applies (what is and isn't
 * copied, the environment rewrite, Laravel mail and Redis).
 *
 * SETTINGS (sites.preview_settings, JSON PreviewSettings, on the live site)
 *   Turning previews on adds a pull_request (GitHub) / merge request (GitLab)
 *   webhook to the repository with the site's source control token, like auto
 *   deploy does for pushes, with its own secret. If the token can't, the page
 *   shows the URL and secret to add it by hand. Previews and their deploys are
 *   recorded as the admin who turned them on. Turning them off removes the
 *   webhook and deletes the previews.
 *
 * A DELIVERY (handle, POST /api/webhooks/previews/:id, no sign-in)
 *   1. the signature (GitHub) or token (GitLab) must match the secret
 *   2. only requests on the site's repository count. Requests from forks are
 *      refused: their code would run on the server with the site's settings.
 *   3. opened / reopened / pushed to: the preview is made (within the limits:
 *      the site's maximum, the plan's sites, a team that isn't view only), or
 *      deployed again. A preview whose making failed is made again.
 *      closed / merged: the preview is marked closed.
 *   Deliveries for one site are handled one at a time, in order.
 *
 * THE SWEEP (sync, from the deploy runner every 15 s, in the process holding
 * the deploy-runner lease)
 *   - edits the comment when the preview's state changes (making, building,
 *     deployed, failed, removed)
 *   - after the first good deploy, asks Let's Encrypt for a certificate when
 *     HTTPS is on (the base domain needs a wildcard DNS record anyway)
 *   - deletes closed previews once nothing runs on them (queued deploys are
 *     cancelled first), and the previews of a live site that is gone or has
 *     previews turned off
 */

import { createHmac, randomBytes } from "node:crypto";
import { Site } from "../models/Site.js";
import { Deployment } from "../models/Deployment.js";
import { CryptoService } from "./CryptoService.js";
import { SiteDeployer, canDeploy } from "./SiteDeployer.js";
import { accessFor, check } from "./EntitlementService.js";
import { audit } from "./RouteGuard.js";
import { needsPort } from "./SiteTypes.js";
import { CopyEvents } from "./CopyEvents.js";
import {
    AutoDeployError,
    addHook,
    api,
    appUrl,
    connectionOf,
    decryptOrEmpty,
    removeHook,
    sameSecret,
    type Connection,
    type WebhookAnswer,
} from "./AutoDeploy.js";
import {
    StagingCopy,
    freePort,
    newAuthPassword,
    previewUser,
    readInfo,
    taskRunning,
    unsupportedReason,
    type LiveSite,
    type PreviewMeta,
} from "./StagingCopy.js";

const s = (v: unknown) => String(v ?? "");

const DOMAIN = /^(?=.{1,240}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const BRANCH = /^[A-Za-z0-9._\/-]{1,100}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const DEFAULT_MAX_PREVIEWS = 3;
export const MAX_PREVIEWS_CAP = 10;

// ---------------------------------------------------------------- settings

export interface PreviewSettings {
    enabled: boolean;
    /** Previews live at pr-<number>.<base_domain>; needs a wildcard DNS record. */
    base_domain: string;
    /** Live databases each preview gets a copy of. */
    database_ids: number[];
    /** Copy the data from this staging copy of the site instead of the live site (0: the live site). */
    copy_from: number;
    copy_files: boolean;
    protect: boolean;
    /** Encrypted. One password for all the site's previews (user "preview"). */
    auth_password: string;
    https: boolean;
    ssl_email: string;
    max: number;
    /** Post and keep a comment on the request. */
    comment: boolean;
    /** Who turned previews on: previews and their deploys are recorded as them. */
    user_id: number;
    /** Encrypted. */
    webhook_secret: string;
    webhook_id: string;
}

export function readSettings(raw: unknown): PreviewSettings {
    let v: Record<string, unknown> = {};
    try {
        const parsed = raw ? JSON.parse(s(raw)) : {};
        v = parsed && typeof parsed === "object" ? parsed : {};
    } catch {
        v = {};
    }
    const max = Number(v.max);
    return {
        enabled: v.enabled === true,
        base_domain: DOMAIN.test(s(v.base_domain)) ? s(v.base_domain) : "",
        database_ids: Array.isArray(v.database_ids) ? v.database_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [],
        copy_from: Number(v.copy_from) > 0 ? Number(v.copy_from) : 0,
        copy_files: v.copy_files !== false,
        protect: v.protect !== false,
        auth_password: s(v.auth_password),
        https: v.https === true,
        ssl_email: EMAIL.test(s(v.ssl_email)) ? s(v.ssl_email) : "",
        max: Number.isInteger(max) && max >= 1 && max <= MAX_PREVIEWS_CAP ? max : DEFAULT_MAX_PREVIEWS,
        comment: v.comment !== false,
        user_id: Number(v.user_id) || 0,
        webhook_secret: s(v.webhook_secret),
        webhook_id: s(v.webhook_id),
    };
}

export const suggestBase = (domain: string) => `preview.${domain.replace(/^www\./, "")}`;
export const previewDomain = (number: number, base: string) => `pr-${number}.${base}`;
export const previewWebhookUrl = (siteId: number) => `${appUrl()}/api/webhooks/previews/${siteId}`;

/**
 * Checks what the settings form sent. `dbIds` are the databases on the live
 * site's server, `stagingIds` the site's ready staging copies (to copy the
 * data from). Returns the new settings (secrets and webhook kept) or errors.
 */
export function readSettingsInput(
    body: Record<string, unknown>,
    current: PreviewSettings,
    dbIds: Set<number>,
    stagingIds: Set<number> = new Set(),
): { value: PreviewSettings; errors: null } | { value: null; errors: Record<string, string[]> } {
    const errors: Record<string, string[]> = {};
    const fail = (field: string, message: string) => (errors[field] ||= []).push(message);
    const value: PreviewSettings = { ...current };

    value.enabled = body.enabled === true;

    const base = s(body.base_domain).trim().toLowerCase().replace(/^\*\./, "").replace(/\.$/, "");
    if (!DOMAIN.test(base)) fail("base_domain", "Enter a domain, e.g. preview.example.com (at most 240 characters).");
    value.base_domain = base;

    const ids = Array.isArray(body.database_ids) ? [...new Set(body.database_ids.map(Number))] : [];
    if (ids.some((n) => !Number.isInteger(n) || n <= 0 || !dbIds.has(n))) fail("database_ids", "One of the databases isn't on this server.");
    else if (ids.length > 10) fail("database_ids", "Copy at most 10 databases.");
    value.database_ids = ids;

    const from = Number(body.copy_from ?? 0) || 0;
    if (from && !stagingIds.has(from)) fail("copy_from", "Choose the live site or one of its ready staging copies.");
    value.copy_from = stagingIds.has(from) ? from : 0;

    value.copy_files = body.copy_files !== false;
    value.protect = body.protect !== false;
    value.comment = body.comment !== false;

    value.https = body.https === true;
    const email = s(body.ssl_email).trim().toLowerCase();
    if (value.https && (!EMAIL.test(email) || email.length > 254)) fail("ssl_email", "Let's Encrypt needs an email address for expiry notices.");
    value.ssl_email = EMAIL.test(email) ? email : "";

    const max = Number(body.max ?? DEFAULT_MAX_PREVIEWS);
    if (!Number.isInteger(max) || max < 1 || max > MAX_PREVIEWS_CAP) fail("max", `Choose 1 to ${MAX_PREVIEWS_CAP}.`);
    value.max = Number.isInteger(max) ? Math.min(Math.max(max, 1), MAX_PREVIEWS_CAP) : DEFAULT_MAX_PREVIEWS;

    if (!value.auth_password || body.new_password === true) value.auth_password = CryptoService.encrypt(newAuthPassword());

    return Object.keys(errors).length ? { value: null, errors } : { value, errors: null };
}

// ---------------------------------------------------------------- deliveries

export interface PullEvent {
    action: "open" | "update" | "close" | "ignore";
    /** Why it is ignored. */
    reason: string;
    number: number;
    title: string;
    url: string;
    author: string;
    branch: string;
    head_sha: string;
    /** The repository the request is on. */
    repository: string;
    /** The changes come from another repository (a fork). */
    fork: boolean;
}

const ignore = (reason: string): PullEvent => ({
    action: "ignore",
    reason,
    number: 0,
    title: "",
    url: "",
    author: "",
    branch: "",
    head_sha: "",
    repository: "",
    fork: false,
});

/** Reads a GitHub pull_request or GitLab "Merge Request Hook" delivery. */
export function readPullEvent(kind: string, event: string, body: any): PullEvent {
    if (kind === "github") {
        if (event !== "pull_request") return ignore(`Only pull request events make previews (got ${event || "none"}).`);
        const pr = body?.pull_request ?? {};
        const actions: Record<string, PullEvent["action"]> = {
            opened: "open",
            reopened: "open",
            ready_for_review: "open",
            synchronize: "update",
            closed: "close",
        };
        const action = actions[s(body?.action)];
        if (!action) return ignore(`Nothing to do for "${s(body?.action) || "unknown"}".`);
        const base = s(pr.base?.repo?.full_name || body?.repository?.full_name);
        const head = s(pr.head?.repo?.full_name);
        return {
            action,
            reason: "",
            number: Number(body?.number ?? pr.number) || 0,
            title: s(pr.title).split("\n")[0].slice(0, 200),
            url: s(pr.html_url),
            author: s(pr.user?.login),
            branch: s(pr.head?.ref),
            head_sha: s(pr.head?.sha),
            repository: s(body?.repository?.full_name || base),
            fork: !head || head.toLowerCase() !== base.toLowerCase(),
        };
    }

    if (event !== "Merge Request Hook") return ignore(`Only merge request events make previews (got ${event || "none"}).`);
    const mr = body?.object_attributes ?? {};
    const raw = s(mr.action);
    let action: PullEvent["action"] | undefined = ({ open: "open", reopen: "open", close: "close", merge: "close" } as Record<string, PullEvent["action"]>)[raw];
    // "update" is sent for title and label edits too; only new commits (oldrev) deploy.
    if (raw === "update") action = mr.oldrev ? "update" : undefined;
    if (!action) return ignore(`Nothing to do for "${raw || "unknown"}".`);
    return {
        action,
        reason: "",
        number: Number(mr.iid) || 0,
        title: s(mr.title).split("\n")[0].slice(0, 200),
        url: s(mr.url),
        author: s(body?.user?.username),
        branch: s(mr.source_branch),
        head_sha: s(mr.last_commit?.id),
        repository: s(body?.project?.path_with_namespace),
        fork: Number(mr.source_project_id) !== Number(mr.target_project_id),
    };
}

// ---------------------------------------------------------------- the comment

export interface CommentState {
    /** Changes whenever the comment should be edited. */
    key: string;
    status: "making" | "building" | "deployed" | "failed" | "removed" | "refused";
    detail: string;
}

interface StateSite {
    status: string;
    domain: string;
    ssl_mode?: unknown;
    ssl_status?: unknown;
    error?: unknown;
}

interface StateDeployment {
    id: number;
    status: string;
    commit_sha?: unknown;
}

/** What the comment should say about a preview, from its row and its latest deployment. */
export function stateOf(site: StateSite, latest: StateDeployment | null, closed: boolean): CommentState {
    if (closed || site.status === "deleting") return { key: "removed", status: "removed", detail: "" };
    if (site.status === "failed") return { key: `failed-make:${s(site.error).slice(0, 60)}`, status: "failed", detail: s(site.error) || "Making the preview failed." };
    if (site.status !== "ready") return { key: "making", status: "making", detail: "" };
    const https = s(site.ssl_status) === "active" ? "s" : "";
    if (!latest) return { key: `building:${https}`, status: "building", detail: "" };
    const commit = s(latest.commit_sha).slice(0, 7);
    if (latest.status === "queued" || latest.status === "deploying") return { key: `building:${latest.id}:${https}`, status: "building", detail: commit };
    if (latest.status === "success") return { key: `deployed:${latest.id}:${https}`, status: "deployed", detail: commit };
    return { key: `failed:${latest.id}:${https}`, status: "failed", detail: latest.status === "cancelled" ? "The deployment was cancelled." : commit };
}

const STATUS_LINE: Record<CommentState["status"], string> = {
    making: "⏳ Making the preview (copying the site, its data and files)…",
    building: "🔨 Deploying…",
    deployed: "✅ Deployed",
    failed: "❌ Failed",
    removed: "🗑️ Removed: the request was closed.",
    refused: "⚠️ No preview",
};

/** The comment's text (Markdown, the same on GitHub and GitLab). Never holds the password. */
export function commentBody(o: {
    number: number;
    state: CommentState;
    address: string;
    protect: boolean;
    pageUrl: string;
}): string {
    const lines = [`**Flux preview** for #${o.number}`, ""];
    if (o.state.status === "refused") {
        lines.push(`${STATUS_LINE.refused}: ${o.state.detail}`);
        return lines.join("\n");
    }
    let status = STATUS_LINE[o.state.status];
    if (o.state.status === "deployed" || o.state.status === "building") {
        if (o.state.detail) status += ` \`${o.state.detail}\``;
    } else if (o.state.status === "failed" && o.state.detail) {
        status += /^[0-9a-f]{7}$/.test(o.state.detail) ? ` \`${o.state.detail}\`` : `: ${o.state.detail.slice(0, 300)}`;
    }
    lines.push("| | |", "|---|---|");
    if (o.state.status !== "removed") lines.push(`| Address | ${o.address} |`);
    lines.push(`| Status | ${status} |`);
    if (o.state.status !== "removed" && o.protect) lines.push("| Password | user `preview`; team admins find the password in Flux (Site → Previews). |");
    if (o.pageUrl && o.state.status !== "removed") lines.push(`| Logs | [Deployments in Flux](${o.pageUrl}) |`);
    lines.push("", "_Deployed again on every push; deleted when this request is closed or merged._");
    return lines.join("\n");
}

async function postComment(sc: Connection, repository: string, number: number, commentId: string, body: string): Promise<string> {
    const token = CryptoService.decrypt(sc.token);
    const repo = encodeURIComponent(repository);
    if (commentId) {
        const r = sc.kind === "github"
            ? await api(sc.kind, token, "PATCH", `/repos/${repository}/issues/comments/${encodeURIComponent(commentId)}`, { body })
            : await api(sc.kind, token, "PUT", `/projects/${repo}/merge_requests/${number}/notes/${encodeURIComponent(commentId)}`, { body });
        if (r.ok) return commentId;
        if (r.status !== 404) throw new Error(`HTTP ${r.status}`);
        // Deleted by someone: post a new one.
    }
    const r = sc.kind === "github"
        ? await api(sc.kind, token, "POST", `/repos/${repository}/issues/${number}/comments`, { body })
        : await api(sc.kind, token, "POST", `/projects/${repo}/merge_requests/${number}/notes`, { body });
    if (!r.ok || !r.data?.id) throw new Error(`HTTP ${r.status}`);
    return s(r.data.id);
}

// ---------------------------------------------------------------- rows

interface LiveRow extends LiveSite {
    user_id: number;
    status: string;
    branch: string;
    origin: string | null;
    staging_of: number | null;
    preview_settings: string | null;
}

interface PreviewRow {
    id: number;
    team_id: number;
    server_id: number;
    user_id: number;
    domain: string;
    status: string;
    error: string;
    ssl_mode: string;
    ssl_status: string;
    staging_of: number;
    staging_info: string | null;
    preview_number: number;
    updated_at: string;
    source_control_id: number;
    repository: string;
    [key: string]: unknown;
}

const ignored = (reason: string): WebhookAnswer => ({ status: 202, body: { ok: true, deployed: false, reason } });

/** Deliveries for one site run one after the other. */
const chains = new Map<number, Promise<unknown>>();
function serially<T>(siteId: number, work: () => Promise<T>): Promise<T> {
    const prev = chains.get(siteId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(work);
    chains.set(siteId, next);
    void next.finally(() => {
        if (chains.get(siteId) === next) chains.delete(siteId);
    }).catch(() => undefined);
    return next;
}

async function previewsOf(liveId: number): Promise<PreviewRow[]> {
    return (await Site.query().where("staging_of", liveId).whereNotNull("preview_number").get()) as unknown as PreviewRow[];
}

const pageUrl = (row: { id: number; server_id: number }) => {
    const base = s(process.env.APP_URL).replace(/\/+$/, "");
    return base ? `${base}/servers/${row.server_id}/sites/${row.id}/deploy` : "";
};

const addressOf = (row: { domain: string; ssl_status?: unknown }) => `${s(row.ssl_status) === "active" ? "https" : "http"}://${row.domain}`;

/** Posts a comment for a request that got no preview (only when it is opened, so pushes don't repeat it). */
async function refuse(live: LiveRow, settings: PreviewSettings, pr: PullEvent, reason: string): Promise<WebhookAnswer> {
    if (settings.comment && pr.action === "open") {
        const sc = await connectionOf(live);
        if (sc) {
            const body = commentBody({ number: pr.number, state: { key: "refused", status: "refused", detail: reason }, address: "", protect: false, pageUrl: "" });
            await postComment(sc, s(live.repository), pr.number, "", body).catch((err) => console.warn(`[previews] couldn't comment on #${pr.number} of ${live.repository}:`, err?.message ?? err));
        }
    }
    return ignored(reason);
}

async function saveMeta(row: PreviewRow, patch: Partial<PreviewMeta>): Promise<void> {
    const fresh = (await Site.find(row.id)) as PreviewRow | null;
    if (!fresh) return;
    const info = readInfo(fresh.staging_info);
    if (!info.preview) return;
    info.preview = { ...info.preview, ...patch };
    await Site.update(row.id, { staging_info: JSON.stringify(info) });
    CopyEvents.notify(row.id, Number(fresh.staging_of));
}

/** Queues a deploy of a ready preview, unless one is already waiting to start. */
async function deployPreview(row: PreviewRow, userId: number): Promise<WebhookAnswer> {
    const waiting = await Deployment.where("site_id", row.id).where("status", "queued").exists();
    if (waiting) return ignored("A deployment of the preview is already queued; it will pull this commit.");
    const queued = await SiteDeployer.enqueue(row.id, userId, "push");
    if (!queued) return { status: 500, body: { error: "Couldn't queue the deployment." } };
    return { status: 202, body: { ok: true, deployed: true, deployment_id: queued.id, site_id: row.id } };
}

async function openOrUpdate(live: LiveRow, settings: PreviewSettings, pr: PullEvent): Promise<WebhookAnswer> {
    const userId = settings.user_id || Number(live.user_id);
    const existing = (await previewsOf(live.id)).find((p) => Number(p.preview_number) === pr.number) ?? null;

    if (existing) {
        const info = readInfo(existing.staging_info);
        await saveMeta(existing, { title: pr.title, head_sha: pr.head_sha, url: pr.url || info.preview?.url || "", closed_at: 0 });
        if (existing.status === "deleting") return ignored("The preview is being deleted. Push again once it's gone to make a new one.");
        if (existing.status === "ready") return deployPreview(existing, userId);
        if (existing.status === "failed" && !taskRunning(info)) {
            // A new commit may fix it: make the preview again (every step can run again).
            info.task = { kind: "create", state: "running", step: "queued", started_at: Date.now(), finished_at: 0, error: "" };
            await Site.update(existing.id, { status: "pending", step: "pending", error: "", staging_info: JSON.stringify(info) });
            const { dispatch } = await import("@tylix/core");
            await dispatch("CopyToStaging", { siteId: existing.id, kind: "create" });
            return { status: 202, body: { ok: true, deployed: true, retried: true, site_id: existing.id } };
        }
        return ignored("The preview is still being made; its first deploy pulls the newest commit.");
    }

    // ---- a new preview ----
    if (pr.fork) return refuse(live, settings, pr, "Requests from forks don't get previews: their code would run on your server with this site's settings.");
    if (!BRANCH.test(pr.branch) || pr.branch.includes("..")) return refuse(live, settings, pr, "The branch name can't be used.");
    if (pr.branch === live.branch) return refuse(live, settings, pr, `The request's branch is the one ${live.domain} deploys.`);
    const reason = unsupportedReason(live);
    if (reason) return refuse(live, settings, pr, reason);

    const open = (await previewsOf(live.id)).filter((p) => !readInfo(p.staging_info).preview?.closed_at);
    if (open.length >= settings.max) {
        return refuse(live, settings, pr, `${live.domain} already has ${open.length} preview${open.length === 1 ? "" : "s"}, the most allowed in Flux. Close a request, or raise the limit on the site's Previews page.`);
    }
    const plan = await check(Number(live.team_id), "sites");
    if (!plan.allowed) return refuse(live, settings, pr, "The team's plan has no room for another site.");

    const domain = previewDomain(pr.number, settings.base_domain);
    const onServer = await Site.onServer(live.server_id, ["domain", "isolated_user", "port", "type"]);
    if (onServer.some((x) => x.domain === domain)) return refuse(live, settings, pr, `${domain} already exists on the server.`);
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(s(live.isolated_user))) return refuse(live, settings, pr, "The site's unix user can't be used to name the preview's.");

    const user = previewUser(live.isolated_user, pr.number, onServer.map((x) => x.isolated_user));
    const port = needsPort(live.type) ? freePort(onServer.filter((x) => needsPort(x.type)).map((x) => Number(x.port))) : 0;
    const meta: PreviewMeta = {
        number: pr.number,
        title: pr.title,
        url: pr.url,
        author: pr.author,
        branch: pr.branch,
        head_sha: pr.head_sha,
        comment_id: "",
        reported: "",
        ssl_tried: false,
        closed_at: 0,
    };
    const row = await StagingCopy.create(live, {
        domain,
        branch: pr.branch,
        isolatedUser: user,
        port,
        userId,
        databaseIds: settings.database_ids,
        copyFiles: settings.copy_files,
        protect: settings.protect,
        authUser: "preview",
        authPassword: decryptOrEmpty(settings.auth_password),
        suffix: `_pr${pr.number}`,
        preview: meta,
        copyFrom: settings.copy_from,
    });
    if (!row) return { status: 500, body: { error: "Couldn't save the preview." } };

    await audit({
        userId,
        teamId: Number(live.team_id),
        serverId: live.server_id,
        event: "site.preview_created",
        level: "success",
        message: `A preview of ${live.domain} for #${pr.number}${pr.title ? ` (${pr.title})` : ""} is being made at ${domain}.`,
        meta: { site_id: row.id, staging_of: live.id, number: pr.number, branch: pr.branch, author: pr.author },
    });
    // The sweep posts the first comment within seconds.
    void Previews.sync();
    return { status: 202, body: { ok: true, deployed: true, created: true, site_id: row.id, domain } };
}

async function close(live: LiveRow, pr: PullEvent): Promise<WebhookAnswer> {
    const existing = (await previewsOf(live.id)).find((p) => Number(p.preview_number) === pr.number);
    if (!existing) return ignored("This request has no preview.");
    await saveMeta(existing, { closed_at: Date.now() });
    void Previews.sync();
    return { status: 202, body: { ok: true, closing: true, site_id: existing.id } };
}

// ---------------------------------------------------------------- the sweep

let syncing = false;
let lastSync = 0;
const SYNC_MS = 15_000;
let syncBroken = false;

// Idle: with no previews anywhere the sweep doesn't read the database every
// 15 s. Any copy event (a preview made in another process too) wakes it, and
// it still looks every IDLE_MS in case a signal was lost.
const IDLE_MS = 5 * 60_000;
let knownPreviews = -1;
let lastFull = 0;
let dirty = true;
let subscribed = false;

function watchCopies(): void {
    if (subscribed) return;
    subscribed = true;
    CopyEvents.onNotify(() => {
        dirty = true;
    }).catch((err) => {
        subscribed = false;
        knownPreviews = -1; // no signals: never trust "idle"
        console.error("[previews] can't receive copy notifications; sweeping every 15 s:", err instanceof Error ? err.message : err);
    });
}

/** True when the sweep can skip this round: no previews last time, nothing changed since, and looked recently. */
export function sweepIsIdle(state: { known: number; dirty: boolean; lastFull: number }, now = Date.now()): boolean {
    return state.known === 0 && !state.dirty && now - state.lastFull < IDLE_MS;
}

async function deletePreview(row: PreviewRow, reason: string): Promise<void> {
    // Settle work first: queued deploys are closed, running ones are asked to stop.
    const busy = (await Deployment.query().select("id", "status").where("site_id", row.id).whereIn("status", ["queued", "deploying"]).get()) as unknown as { id: number; status: string }[];
    if (busy.length) {
        for (const d of busy) {
            if (d.status === "queued") await SiteDeployer.closeOrphan(d.id, "cancelled", "The preview's request was closed.", ["queued"]);
            else await Deployment.update(d.id, { cancel_requested: 1 });
        }
        return; // the next sweep deletes it once nothing runs
    }
    const info = readInfo(row.staging_info);
    if ((row.status === "pending" || row.status === "creating") && taskRunning(info)) return;

    await Site.update(row.id, { status: "deleting", step: "del_services", error: "" });
    CopyEvents.notify(row.id, Number(row.staging_of));
    const { SiteDestroyer } = await import("./SiteDestroyer.js");
    SiteDestroyer.start(row.id);
    await audit({
        userId: Number(row.user_id),
        teamId: Number(row.team_id),
        serverId: row.server_id,
        event: "site.preview_deleted",
        level: "info",
        message: `The preview ${row.domain} is being deleted: ${reason}.`,
        meta: { site_id: row.id, number: row.preview_number },
    });
}

export const Previews = {
    readSettings,

    /** Turns previews on: adds the webhook (or explains why it must be added by hand). Returns a warning, or "". */
    async enable(live: LiveRow, settings: PreviewSettings, userId: number): Promise<{ settings: PreviewSettings; warning: string }> {
        const sc = await connectionOf(live);
        if (!sc) throw new AutoDeployError("Previews work with GitHub and GitLab repositories only.");
        if (!canDeploy(live as never)) throw new AutoDeployError("Connect a repository first.");
        const next: PreviewSettings = { ...settings, enabled: true, user_id: userId };
        let warning = "";
        // Only the first time: a secret that exists may already be in a webhook added by hand.
        if (!decryptOrEmpty(next.webhook_secret)) {
            const secret = randomBytes(32).toString("hex");
            next.webhook_secret = CryptoService.encrypt(secret);
            next.webhook_id = "";
            try {
                next.webhook_id = await addHook(sc, s(live.repository), previewWebhookUrl(live.id), secret, "pull_request");
            } catch (err) {
                warning = err instanceof AutoDeployError ? err.message : `Couldn't reach ${sc.kind === "github" ? "GitHub" : "GitLab"} to add the webhook.`;
                if (!(err instanceof AutoDeployError)) console.error("[previews] add hook:", err);
            }
        }
        return { settings: next, warning };
    },

    /** Turns previews off: removes the webhook and marks every preview closed. Returns a warning, or "". */
    async disable(live: LiveRow, settings: PreviewSettings): Promise<{ settings: PreviewSettings; warning: string; closing: number }> {
        let warning = "";
        if (settings.webhook_id) {
            const sc = await connectionOf(live);
            try {
                if (sc) await removeHook(sc, s(live.repository), settings.webhook_id);
            } catch (err) {
                warning = `Previews are off, but the webhook is still on the repository (${err instanceof AutoDeployError ? err.message : "couldn't reach the provider"}). Flux ignores it; you can delete it in the repository's settings.`;
            }
        }
        const now = Date.now();
        let closing = 0;
        for (const row of await previewsOf(live.id)) {
            if (readInfo(row.staging_info).preview?.closed_at) continue;
            await saveMeta(row, { closed_at: now });
            closing++;
        }
        void Previews.sync();
        return { settings: { ...settings, enabled: false, webhook_id: "", webhook_secret: "" }, warning, closing };
    },

    /** For SiteDestroyer and repository changes: previews off, never throws. Their previews go with the next sweep. */
    async disableQuietly(live: { id: number; preview_settings?: unknown }): Promise<void> {
        try {
            const settings = readSettings(live.preview_settings);
            if (!settings.enabled && !settings.webhook_id) return;
            const row = (await Site.find(live.id)) as LiveRow | null;
            if (!row) return;
            const { settings: next, warning } = await Previews.disable(row, settings);
            await Site.update(live.id, { preview_settings: JSON.stringify(next) });
            if (warning) console.warn(`[previews] site ${live.id}: ${warning}`);
        } catch (err) {
            console.error(`[previews] couldn't turn previews off for site ${live.id}:`, err);
        }
    },

    /** POST /api/webhooks/previews/:id. Never throws. */
    /** Makes the next sweep look, even if it thought nothing was there (this process only). */
    wake(): void {
        dirty = true;
    },

    async handle(siteId: number, headers: Record<string, unknown>, raw: string, body: unknown): Promise<WebhookAnswer> {
        const notFound: WebhookAnswer = { status: 404, body: { error: "Not found." } };
        if (!Number.isInteger(siteId) || siteId <= 0) return notFound;
        const live = (await Site.find(siteId)) as LiveRow | null;
        if (!live) return notFound;
        const settings = readSettings(live.preview_settings);
        const secret = decryptOrEmpty(settings.webhook_secret);
        if (!settings.enabled || !secret) return notFound;
        const sc = await connectionOf(live);
        if (!sc) return notFound;
        const header = (name: string) => s(headers[name]);

        let event = "";
        if (sc.kind === "github") {
            const signature = header("x-hub-signature-256");
            const expected = "sha256=" + createHmac("sha256", secret).update(raw, "utf8").digest("hex");
            if (!signature || !sameSecret(signature, expected)) return { status: 401, body: { error: "Bad signature." } };
            event = header("x-github-event");
            if (event === "ping") return { status: 200, body: { ok: true, pong: true } };
        } else {
            if (!sameSecret(header("x-gitlab-token"), secret)) return { status: 401, body: { error: "Bad token." } };
            event = header("x-gitlab-event");
        }

        const pr = readPullEvent(sc.kind, event, body);
        if (pr.action === "ignore") return ignored(pr.reason);
        if (!pr.number) return ignored("The delivery has no request number.");
        if (pr.repository.toLowerCase() !== s(live.repository).toLowerCase()) {
            return ignored(`This site deploys ${live.repository}, not ${pr.repository || "an unknown repository"}.`);
        }

        return serially(live.id, async () => {
            // Read again: an earlier delivery may have changed things.
            const fresh = (await Site.find(siteId)) as LiveRow | null;
            if (!fresh) return notFound;
            const now = readSettings(fresh.preview_settings);
            if (!now.enabled) return ignored("Previews are off.");
            if (pr.action === "close") return close(fresh, pr);
            if (fresh.team_id && (await accessFor(Number(fresh.team_id))).locked) {
                return ignored("The team is view only until the subscription is paid.");
            }
            return openOrUpdate(fresh, now, pr);
        });
    },

    /**
     * The sweep (see the top of this file). Called from the deploy runner's
     * tick; runs at most every 15 s unless `force`. Never throws.
     */
    async sync(force = false): Promise<void> {
        if (syncBroken || syncing || (!force && Date.now() - lastSync < SYNC_MS)) return;
        watchCopies();
        if (!force && sweepIsIdle({ known: knownPreviews, dirty, lastFull })) return;
        syncing = true;
        lastSync = Date.now();
        try {
            let rows: PreviewRow[];
            try {
                dirty = false;
                rows = (await Site.query().whereNotNull("preview_number").get()) as unknown as PreviewRow[];
                knownPreviews = rows.length;
                lastFull = Date.now();
            } catch (err) {
                if (/preview_number/.test(String(err))) {
                    syncBroken = true;
                    console.error("[previews] sites.preview_number is missing. Run `npx tylix migrate`. Previews are off until restart.");
                    return;
                }
                throw err;
            }

            const lives = new Map<number, LiveRow | null>();
            const liveOf = async (id: number) => {
                if (!lives.has(id)) lives.set(id, ((await Site.find(id)) as LiveRow | null) ?? null);
                return lives.get(id) ?? null;
            };

            for (const row of rows) {
                try {
                    await syncOne(row, await liveOf(Number(row.staging_of)));
                } catch (err) {
                    console.error(`[previews] preview ${row.id} (${row.domain}):`, err);
                }
            }
        } catch (err) {
            console.error("[previews] sweep:", err);
        } finally {
            syncing = false;
        }
    },
};

async function syncOne(row: PreviewRow, live: LiveRow | null): Promise<void> {
    const info = readInfo(row.staging_info);
    const meta = info.preview;
    if (!meta || row.status === "deleting" || row.status === "delete_failed") return;

    const settings = live ? readSettings(live.preview_settings) : null;
    const orphan = !live || live.status === "deleting" || Number(live.team_id) !== Number(row.team_id) || !settings?.enabled;
    if (orphan && !meta.closed_at) {
        await saveMeta(row, { closed_at: Date.now() });
        meta.closed_at = Date.now();
    }

    const latest = (await Deployment.query()
        .select("id", "status", "commit_sha")
        .where("site_id", row.id)
        .orderBy("id", "DESC")
        .first()) as unknown as StateDeployment | null;

    // HTTPS once, after the first good deploy.
    if (!meta.closed_at && settings?.https && settings.ssl_email && !meta.ssl_tried && row.status === "ready" && latest?.status === "success" && s(row.ssl_mode || "none") === "none") {
        await saveMeta(row, { ssl_tried: true });
        const { SiteSsl } = await import("./SiteSsl.js");
        SiteSsl.start(row.id, { mode: "letsencrypt", email: settings.ssl_email });
        row.ssl_mode = "letsencrypt";
        row.ssl_status = "working";
    }

    // The comment, and the Previews page (saveMeta signals it), when the state changes.
    const state = stateOf(row, latest, meta.closed_at > 0);
    if (state.key !== meta.reported) {
        let commentId = meta.comment_id;
        const sc = live && settings?.comment !== false ? await connectionOf(live) : null;
        if (sc && live && s(live.repository) === s(row.repository)) {
            try {
                commentId = await postComment(sc, s(live.repository), meta.number, meta.comment_id, commentBody({
                    number: meta.number,
                    state,
                    address: addressOf(row),
                    protect: info.protect,
                    pageUrl: pageUrl(row),
                }));
            } catch (err) {
                // Remembered anyway, so a token without comment rights isn't asked every 15 s.
                console.warn(`[previews] couldn't comment on #${meta.number} of ${live.repository}:`, err instanceof Error ? err.message : err);
            }
        }
        await saveMeta(row, { comment_id: commentId, reported: state.key });
    }

    if (meta.closed_at) {
        await deletePreview(row, orphan ? "previews were turned off or the live site is gone" : `#${meta.number} was closed`);
    }
}
