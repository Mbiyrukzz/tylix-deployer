/**
 * The team's API keys (services/ApiKeys.ts), managed from Settings → API keys.
 *
 * GET    /api/team/api-keys       the keys (any member; never a key itself), the team's
 *                                 sites to limit a key to, and the expiry choices
 * POST   /api/team/api-keys       admin: { name, can_deploy, can_read_logs, site_ids: "all" | [ids],
 *                                 expires_in_days: 0 | 30 | 90 | 365, code? }. Answers the key
 *                                 once; only its hash is kept. Asks for a two-factor code
 *                                 when the person has two-factor on.
 * GET    /api/team/api-keys/:id/activity
 *                                 any member: the key's last calls and the deployments it started
 * DELETE /api/team/api-keys/:id   admin: the key stops working at once
 *
 * Creating and deleting are written to the activity log, never the key.
 */

import type { Router } from "@tylix/core";
import { ApiKey, type ApiKeyAttributes } from "../models/ApiKey.js";
import { Site } from "../models/Site.js";
import { Deployment } from "../models/Deployment.js";
import { User } from "../models/User.js";
import { withBillingLock } from "../services/BillingLock.js";
import { audit, createGuard, requireStepUp } from "../services/RouteGuard.js";
import { hasRole, requireRole, requireTeam } from "../services/TeamScope.js";
import {
    EXPIRY_CHOICES,
    MAX_KEYS_PER_TEAM,
    expiresAtFor,
    generateKey,
    hashKey,
    prefixOf,
    publicKey,
    readNewKey,
    recentCallsOf,
    mergeCalls,
    ApiKeyUsage,
} from "../services/ApiKeys.js";

type Handler = Parameters<Router["get"]>[1];

const createGuardPerUser = createGuard({ max: 10, windowMs: 60 * 60_000, what: "new API keys" });

async function namesOf(userIds: number[]): Promise<Map<number, string>> {
    const ids = [...new Set(userIds.filter((n) => n > 0))];
    if (ids.length === 0) return new Map();
    const rows = (await User.query().select("id", "name", "email").whereIn("id", ids).get()) as unknown as {
        id: number;
        name?: string;
        email?: string;
    }[];
    return new Map(rows.map((u) => [Number(u.id), String(u.name || u.email || "")]));
}

export async function routes(router: Router, { auth: baseAuth }: { auth: (handler: Handler) => Handler }) {
    const auth = withBillingLock(baseAuth);

    router.get(
        "/api/team/api-keys",
        auth(async (req, res) => {
            const teamId = requireTeam(req, res);
            if (!teamId) return;

            const rows = (await ApiKey.query().where("team_id", teamId).orderBy("id", "DESC").get()) as unknown as ApiKeyAttributes[];
            const names = await namesOf(rows.map((r) => Number(r.user_id)));
            const sites = (await Site.query().select("id", "domain", "server_id", "status").where("team_id", teamId).orderBy("domain", "ASC").get()) as unknown as {
                id: number;
                domain: string;
                server_id: number;
                status: string;
            }[];

            return res.json({
                can_edit: hasRole(req, "admin"),
                keys: rows.map((r) => publicKey(r, names.get(Number(r.user_id)) ?? "")),
                sites: sites.filter((x) => x.status !== "deleting").map((x) => ({ id: Number(x.id), domain: x.domain, server_id: Number(x.server_id) })),
                expiry_choices: EXPIRY_CHOICES,
                max_keys: MAX_KEYS_PER_TEAM,
            });
        }),
    );

    router.post(
        "/api/team/api-keys",
        auth(async (req, res) => {
            const teamId = requireTeam(req, res);
            if (!teamId || !requireRole(req, res, "admin")) return;

            const read = readNewKey((req.body ?? {}) as Record<string, unknown>);
            if ("errors" in read) {
                res.status(422);
                return res.json({ errors: read.errors });
            }
            const input = read.input;

            if (input.siteIds) {
                const mine = (await Site.query().select("id").where("team_id", teamId).whereIn("id", input.siteIds).get()) as unknown as { id: number }[];
                if (mine.length !== input.siteIds.length) {
                    res.status(422);
                    return res.json({ errors: { site_ids: ["One of the sites isn't on this team."] } });
                }
            }

            const count = (await ApiKey.query().select("id").where("team_id", teamId).get()).length;
            if (count >= MAX_KEYS_PER_TEAM) {
                res.status(422);
                return res.json({ error: `A team can have at most ${MAX_KEYS_PER_TEAM} API keys. Delete one you no longer use.` });
            }

            if (!createGuardPerUser(req, res)) return;
            // Last: anyone holding the key can deploy, so it's worth a code.
            if (!(await requireStepUp(req, res, "create an API key"))) return;

            const key = generateKey();
            const row = (await ApiKey.create({
                team_id: teamId,
                user_id: Number(req.user?.userId),
                name: input.name,
                prefix: prefixOf(key),
                token_hash: hashKey(key),
                can_deploy: input.canDeploy ? 1 : 0,
                can_read_logs: input.canReadLogs ? 1 : 0,
                site_ids: input.siteIds ? JSON.stringify(input.siteIds) : null,
                last_used_at: null,
                last_used_ip: null,
                expires_at: expiresAtFor(input.expiresInDays),
            })) as unknown as ApiKeyAttributes | null;

            if (!row) {
                res.status(500);
                return res.json({ error: "Couldn't save the API key." });
            }

            await audit({
                userId: Number(req.user?.userId),
                teamId,
                event: "api_key.created",
                level: "warning",
                message: `API key "${input.name}" (${row.prefix}…) was created${input.canDeploy ? ", able to deploy" : ""}.`,
                meta: { api_key_id: row.id, sites: input.siteIds ?? "all", can_deploy: input.canDeploy, can_read_logs: input.canReadLogs },
            });

            const names = await namesOf([Number(req.user?.userId)]);
            res.status(201);
            return res.json({ ...publicKey(row, names.get(Number(req.user?.userId)) ?? ""), key });
        }),
    );

    router.get(
        "/api/team/api-keys/:id/activity",
        auth(async (req, res) => {
            const teamId = requireTeam(req, res);
            if (!teamId) return;
            const row = (await ApiKey.find(Number(req.params.id))) as ApiKeyAttributes | null;
            if (!row || Number(row.team_id) !== teamId) {
                res.status(404);
                return res.json({ error: "API key not found." });
            }

            // What this process hasn't written yet comes first (other processes write within 30 s).
            const calls = mergeCalls(ApiKeyUsage.pending(Number(row.id)), recentCallsOf(row));
            const deps = (await Deployment.query()
                .select("id", "site_id", "status", "branch", "commit_sha", "commit_message", "queued_at", "finished_at")
                .where("api_key_id", Number(row.id))
                .where("team_id", teamId)
                .orderBy("id", "DESC")
                .limit(10)
                .get()) as unknown as { id: number; site_id: number; status: string; branch: string; commit_sha: string; commit_message: string; queued_at: string; finished_at: string }[];
            const siteIds = [...new Set(deps.map((d) => Number(d.site_id)))];
            const sites = siteIds.length
                ? ((await Site.query().select("id", "domain", "server_id").whereIn("id", siteIds).where("team_id", teamId).get()) as unknown as { id: number; domain: string; server_id: number }[])
                : [];
            const byId = new Map(sites.map((x) => [Number(x.id), x]));

            return res.json({
                calls: calls.map((c) => ({ ...c, at: new Date(c.at).toISOString() })),
                deployments: deps.map((d) => {
                    const site = byId.get(Number(d.site_id));
                    return {
                        id: Number(d.id),
                        status: d.status,
                        branch: d.branch,
                        commit: String(d.commit_sha ?? "").slice(0, 7),
                        message: d.commit_message,
                        queued_at: d.queued_at,
                        finished_at: d.finished_at,
                        site: site ? { id: Number(site.id), domain: site.domain, server_id: Number(site.server_id) } : null,
                    };
                }),
            });
        }),
    );

    router.delete(
        "/api/team/api-keys/:id",
        auth(async (req, res) => {
            const teamId = requireTeam(req, res);
            if (!teamId || !requireRole(req, res, "admin")) return;

            const row = (await ApiKey.find(Number(req.params.id))) as ApiKeyAttributes | null;
            if (!row || Number(row.team_id) !== teamId) {
                res.status(404);
                return res.json({ error: "API key not found." });
            }

            await ApiKey.delete(row.id);
            await audit({
                userId: Number(req.user?.userId),
                teamId,
                event: "api_key.deleted",
                level: "warning",
                message: `API key "${row.name}" (${row.prefix}…) was deleted.`,
                meta: { api_key_id: row.id },
            });

            res.status(204);
            return res.end();
        }),
    );
}
