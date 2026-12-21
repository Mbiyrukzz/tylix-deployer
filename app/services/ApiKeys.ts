/**
 * API keys: deploy from GitHub Actions, GitLab CI or a script without a
 * browser session.
 *
 * A key belongs to a team. It is "flux_" and 40 letters and digits (about
 * 238 random bits). Only its SHA-256 is stored, so it is shown once, when it
 * is made. A slow password hash isn't needed: nobody can guess 238 bits, and
 * every request would pay for it.
 *
 * What a key may do is narrow on purpose, so a key leaked from a CI log
 * can't delete servers or read secrets:
 *   - only the routes in routes/api-v1.ts, never the session API
 *   - only the sites it was given (or every site of the team)
 *   - deploy and cancel only with can_deploy; read deploy logs only with
 *     can_read_logs (logs are masked, but a build can print anything, and a
 *     public repository's CI output is public)
 *
 * A key works only while the person who made it is still an owner or admin
 * of its team: someone who leaves can't keep deploying with a key they made.
 * The team then makes a new one. Expired keys are refused too.
 *
 * req.user for a key request is { userId: creator, teamId, teamRole:
 * "member", apiKeyId }, so shared code that checks roles never treats a key
 * as an admin.
 */

import { createHash, randomBytes } from "node:crypto";
import { createRateLimiter } from "@tylix/core";
import type { TylixRequest, TylixResponse } from "@tylix/core";
import { ApiKey, type ApiKeyAttributes } from "../models/ApiKey.js";
import { TeamService } from "./TeamService.js";
import { clientIp } from "./RouteGuard.js";

export const KEY_PREFIX = "flux_";
const BODY_LENGTH = 40;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
export const KEY_PATTERN = /^flux_[A-Za-z0-9]{40}$/;

export const MAX_KEYS_PER_TEAM = 50;
export const MAX_NAME = 80;
/** Days a new key lasts; 0 never expires. */
export const EXPIRY_CHOICES = [0, 30, 90, 365];

const DAY_MS = 86_400_000;
/** Usage (last used, recent calls) is kept in memory and written at most this often. */
export const FLUSH_EVERY_MS = 30_000;
export const MAX_RECENT_CALLS = 25;

/** A new key: 40 characters from 62, without modulo bias. */
export function generateKey(): string {
    let out = "";
    while (out.length < BODY_LENGTH) {
        for (const byte of randomBytes(64)) {
            // 248 = 4 * 62: bytes above it would favour the first letters.
            if (byte < 248 && out.length < BODY_LENGTH) out += ALPHABET[byte % 62];
        }
    }
    return KEY_PREFIX + out;
}

export const hashKey = (key: string) => createHash("sha256").update(key, "utf8").digest("hex");

/** What lists show: "flux_" and the first 6 characters. */
export const prefixOf = (key: string) => key.slice(0, KEY_PREFIX.length + 6);

/** The site ids a key is limited to, or null for every site. */
export function siteIdsOf(row: Pick<ApiKeyAttributes, "site_ids">): number[] | null {
    if (row.site_ids === null || row.site_ids === undefined || row.site_ids === "") return null;
    try {
        const list = JSON.parse(String(row.site_ids));
        return Array.isArray(list) ? list.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
    } catch {
        // Unreadable: no sites, never all of them.
        return [];
    }
}

export function allowsSite(row: Pick<ApiKeyAttributes, "site_ids">, siteId: number): boolean {
    const ids = siteIdsOf(row);
    return ids === null || ids.includes(Number(siteId));
}

export const canDeployWith = (row: Pick<ApiKeyAttributes, "can_deploy">) => Number(row.can_deploy) === 1;
export const canReadLogsWith = (row: Pick<ApiKeyAttributes, "can_read_logs">) => Number(row.can_read_logs) === 1;

export const isExpired = (row: Pick<ApiKeyAttributes, "expires_at">, now = Date.now()) =>
    row.expires_at !== null && row.expires_at !== undefined && Number(row.expires_at) > 0 && Number(row.expires_at) <= now;

export interface NewKeyInput {
    name: string;
    canDeploy: boolean;
    canReadLogs: boolean;
    /** null for every site. */
    siteIds: number[] | null;
    expiresInDays: number;
}

/**
 * Reads the create form. Returns the input or field errors. Site ids are
 * checked against the team's sites by the caller.
 */
export function readNewKey(body: Record<string, unknown>): { input: NewKeyInput } | { errors: Record<string, string[]> } {
    const errors: Record<string, string[]> = {};
    const name = String(body.name ?? "").trim().replace(/\s+/g, " ");
    if (!name) errors.name = ["Give the key a name, such as GitHub Actions."];
    else if (name.length > MAX_NAME || /[\u0000-\u001f]/.test(name)) errors.name = [`Use at most ${MAX_NAME} characters.`];

    let siteIds: number[] | null = null;
    if (body.site_ids !== "all" && body.site_ids !== undefined && body.site_ids !== null) {
        if (!Array.isArray(body.site_ids)) errors.site_ids = ["Choose every site or a list of sites."];
        else {
            siteIds = [...new Set(body.site_ids.map(Number))];
            if (siteIds.some((n) => !Number.isInteger(n) || n <= 0)) errors.site_ids = ["One of the sites isn't valid."];
            else if (siteIds.length === 0) errors.site_ids = ["Choose at least one site, or every site."];
            else if (siteIds.length > 200) errors.site_ids = ["Choose at most 200 sites, or every site."];
        }
    }

    const days = body.expires_in_days === undefined ? 0 : Number(body.expires_in_days);
    if (!EXPIRY_CHOICES.includes(days)) errors.expires_in_days = ["Choose when the key expires."];

    // A key with neither can still list sites and follow deployments (a status board).
    const canDeploy = body.can_deploy !== false;
    const canReadLogs = body.can_read_logs === true;

    if (Object.keys(errors).length > 0) return { errors };
    return { input: { name, canDeploy, canReadLogs, siteIds, expiresInDays: days } };
}

export const expiresAtFor = (days: number, now = Date.now()) => (days > 0 ? now + days * DAY_MS : null);

const lastUsed = (row: ApiKeyAttributes) => Math.max(Number(row.last_used_at) || 0, ApiKeyUsage.pending(Number(row.id))[0]?.at ?? 0);

/** A key as lists show it. Never the hash. */
export function publicKey(row: ApiKeyAttributes, creatorName = "") {
    return {
        id: Number(row.id),
        name: row.name,
        prefix: row.prefix,
        can_deploy: canDeployWith(row),
        can_read_logs: canReadLogsWith(row),
        site_ids: siteIdsOf(row),
        created_by: creatorName,
        created_at: row.created_at,
        // Calls this process hasn't written yet count too.
        last_used_at: lastUsed(row) ? new Date(lastUsed(row)).toISOString() : null,
        last_used_ip: ApiKeyUsage.pending(Number(row.id))[0]?.ip || row.last_used_ip || null,
        expires_at: row.expires_at ? new Date(Number(row.expires_at)).toISOString() : null,
        expired: isExpired(row),
    };
}

// ---------------------------------------------------------------- checking a request

/** The key behind a request that passed apiAuth. */
export function keyOf(req: TylixRequest): ApiKeyAttributes {
    return (req as unknown as { apiKey: ApiKeyAttributes }).apiKey;
}

// Wrong keys aren't locked out per address: nobody can guess 238 bits, and
// behind a proxy every caller can share one address, so a lockout would let
// anyone block every CI pipeline. A wrong key costs one indexed lookup.
// Per key: generous for CI that polls, low enough to stop a runaway loop.
const perKey = createRateLimiter({ max: 120, windowMs: 60_000 });

function refuse(res: TylixResponse, status: number, error: string, code: string) {
    res.status(status);
    return res.json({ error, code });
}

/** The key in "Authorization: Bearer flux_...", or "" when there is none. */
export function bearerKey(req: TylixRequest): string {
    const header = String((req.headers as Record<string, unknown> | undefined)?.authorization ?? "");
    const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
    return m ? m[1] : "";
}

/**
 * Checks the key, answers 401 or 429 itself when it can't be used, and sets
 * req.user and req.apiKey for the handler. Only the Authorization header is
 * read: a browser's session cookie never stands in for a key.
 */
export function apiAuth<R extends TylixRequest, S extends TylixResponse>(handler: (req: R, res: S) => unknown) {
    return async (req: R, res: S) => {
        const key = bearerKey(req);
        if (!key) return refuse(res, 401, 'Send your API key in the header "Authorization: Bearer flux_…". Make one under Settings → API keys.', "NO_KEY");
        if (!KEY_PATTERN.test(key)) return refuse(res, 401, "That isn't a Flux API key. Keys start with flux_ and are 45 characters long.", "BAD_KEY");

        const row = (await ApiKey.query().where("token_hash", hashKey(key)).first()) as ApiKeyAttributes | null;
        if (!row) return refuse(res, 401, "This API key doesn't exist. It may have been deleted.", "UNKNOWN_KEY");
        if (isExpired(row)) return refuse(res, 401, `The API key "${row.name}" has expired. Make a new one under Settings → API keys.`, "EXPIRED_KEY");

        const member = await TeamService.membership(Number(row.team_id), Number(row.user_id));
        const role = String(member?.role ?? "");
        if (role !== "owner" && role !== "admin") {
            return refuse(
                res,
                401,
                `The API key "${row.name}" stopped working because the person who made it is no longer an owner or admin of the team. Make a new one under Settings → API keys.`,
                "CREATOR_GONE",
            );
        }

        const limit = perKey(`key:${row.id}`);
        if (!limit.allowed) {
            (res as unknown as { setHeader?: (n: string, v: string) => void }).setHeader?.("Retry-After", String(limit.retryAfterSeconds));
            return refuse(res, 429, `Too many requests with this key. Try again in ${limit.retryAfterSeconds} seconds.`, "RATE_LIMITED");
        }

        req.user = { userId: Number(row.user_id), teamId: Number(row.team_id), teamRole: "member", apiKeyId: Number(row.id) } as never;
        (req as unknown as { apiKey: ApiKeyAttributes }).apiKey = row;
        const ip = clientIp(req).slice(0, 64);
        const r = req as unknown as { method?: string; path?: string; url?: string };
        const path = String(r.path || String(r.url ?? "").split("?")[0]).slice(0, 200);
        try {
            return await handler(req, res);
        } finally {
            // Bookkeeping only: buffered, never slows down or fails the request.
            ApiKeyUsage.record(Number(row.id), {
                at: Date.now(),
                method: String(r.method ?? "GET").toUpperCase().slice(0, 8),
                path,
                status: Number((res as unknown as { statusCode?: number }).statusCode) || 200,
                ip,
            });
        }
    };
}

// ---------------------------------------------------------------- usage

export interface ApiCall {
    at: number;
    method: string;
    path: string;
    status: number;
    ip: string;
}

/** The stored recent calls, newest first; anything unreadable is none. */
export function recentCallsOf(row: { recent_calls?: unknown }): ApiCall[] {
    try {
        const v = JSON.parse(String(row.recent_calls ?? "") || "[]");
        if (!Array.isArray(v)) return [];
        return v
            .filter((c) => c && Number(c.at) > 0)
            .map((c) => ({ at: Number(c.at), method: String(c.method ?? ""), path: String(c.path ?? ""), status: Number(c.status) || 0, ip: String(c.ip ?? "") }))
            .slice(0, MAX_RECENT_CALLS);
    } catch {
        return [];
    }
}

/** Newer calls first, the stored ones after, at most MAX_RECENT_CALLS. */
export function mergeCalls(fresh: ApiCall[], stored: ApiCall[]): ApiCall[] {
    return [...fresh, ...stored].sort((a, b) => b.at - a.at).slice(0, MAX_RECENT_CALLS);
}

/**
 * Usage of keys in this process, written every FLUSH_EVERY_MS instead of on
 * every request (a CI job polling a deployment makes dozens of calls). Each
 * process merges its own calls into what is stored. A crash loses at most
 * the last 30 s of bookkeeping, never a request.
 */
const buffer = new Map<number, ApiCall[]>();
let flushTimer: ReturnType<typeof setTimeout> | undefined;
let flushing: Promise<void> | null = null;

export const ApiKeyUsage = {
    record(keyId: number, call: ApiCall): void {
        const calls = buffer.get(keyId) ?? [];
        calls.unshift(call);
        buffer.set(keyId, calls.slice(0, MAX_RECENT_CALLS));
        if (!flushTimer) {
            flushTimer = setTimeout(() => {
                flushTimer = undefined;
                void ApiKeyUsage.flush();
            }, FLUSH_EVERY_MS);
            flushTimer.unref?.();
        }
    },

    /** Calls recorded in this process and not written yet (newest first). */
    pending(keyId: number): ApiCall[] {
        return buffer.get(keyId) ?? [];
    },

    /** Writes what is buffered. Never throws. */
    async flush(): Promise<void> {
        if (flushing) return flushing;
        flushing = (async () => {
            const batch = [...buffer.entries()];
            buffer.clear();
            for (const [keyId, calls] of batch) {
                try {
                    const row = (await ApiKey.find(keyId)) as ApiKeyAttributes | null;
                    if (!row || calls.length === 0) continue;
                    const merged = mergeCalls(calls, recentCallsOf(row));
                    await ApiKey.update(keyId, {
                        last_used_at: Math.max(Number(row.last_used_at) || 0, calls[0].at),
                        last_used_ip: calls[0].ip,
                        recent_calls: JSON.stringify(merged),
                    });
                } catch (err) {
                    console.error(`[api-keys] couldn't save the usage of key ${keyId}:`, err instanceof Error ? err.message : err);
                }
            }
        })().finally(() => {
            flushing = null;
        });
        return flushing;
    },
};

process.once("beforeExit", () => void ApiKeyUsage.flush());
