/**
 * Alert settings of the signed-in user's current team (services/Alerts.ts).
 *
 * GET  /api/team/alerts        the settings and recent alerts (any member; the
 *                              details of an alert only for admins, as they can
 *                              quote a deploy log)
 * PUT  /api/team/alerts        admin: { email, deploy, backup, ssl, server, site, slack_url, discord_url },
 *                              any of them; an empty URL disconnects
 * POST /api/team/alerts/test   admin: { channel: "email" | "slack" | "discord" }
 *
 * A saved webhook address is never sent back: whoever has it can post to the channel.
 */

import type { Router } from "@tylix/core";
import { Alerts, type AlertChannel, type AlertSettings } from "../services/Alerts.js";
import { webhookProblem } from "../services/AlertRules.js";
import { withBillingLock } from "../services/BillingLock.js";
import { parseTime } from "../services/DeployState.js";
import { audit, createGuard } from "../services/RouteGuard.js";
import { hasRole, requireRole, requireTeam } from "../services/TeamScope.js";

type Handler = Parameters<Router["get"]>[1];

const view = (x: AlertSettings) => ({
    email: x.email,
    deploy: x.deploy,
    backup: x.backup,
    ssl: x.ssl,
    server: x.server,
    site: x.site,
    slack: x.slack !== "",
    discord: x.discord !== "",
});

export async function routes(router: Router, { auth: baseAuth }: { auth: (handler: Handler) => Handler }) {
    const auth = withBillingLock(baseAuth);
    const testGuard = createGuard({ max: 5, windowMs: 60_000, what: "test alerts" });
    Alerts.start();

    router.get(
        "/api/team/alerts",
        auth(async (req, res) => {
            const teamId = requireTeam(req, res);
            if (!teamId) return;
            const admin = hasRole(req, "admin");
            const recent = await Alerts.recent(teamId);
            return res.json({
                can_edit: admin,
                settings: view(await Alerts.settingsOf(teamId)),
                recent: recent.map((a) => ({
                    id: Number(a.id),
                    event: a.event,
                    title: a.title,
                    message: admin ? a.message : "",
                    path: a.path,
                    status: a.status,
                    error: admin ? String(a.error ?? "") : "",
                    at: new Date(parseTime(a.created_at) || 0).toISOString(),
                })),
            });
        }),
    );

    router.put(
        "/api/team/alerts",
        auth(async (req, res) => {
            const teamId = requireTeam(req, res);
            if (!teamId || !requireRole(req, res, "admin")) return;

            const body = (req.body ?? {}) as Record<string, unknown>;
            const change: Partial<AlertSettings> = {};
            for (const key of ["email", "deploy", "backup", "ssl", "server", "site"] as const) {
                if (typeof body[key] === "boolean") change[key] = body[key] as boolean;
            }
            for (const kind of ["slack", "discord"] as const) {
                const raw = body[`${kind}_url`];
                if (typeof raw !== "string") continue;
                const url = raw.trim();
                const problem = url === "" ? "" : webhookProblem(kind, url);
                if (problem) {
                    res.status(422);
                    return res.json({ error: problem, errors: { [`${kind}_url`]: [problem] } });
                }
                change[kind] = url;
            }
            if (Object.keys(change).length === 0) {
                res.status(422);
                return res.json({ error: "Nothing to change." });
            }

            const saved = await Alerts.save(teamId, change);
            await audit({
                userId: Number(req.user!.userId),
                teamId,
                event: "alerts.updated",
                message: `Changed the team's alerts (${Object.keys(change).join(", ")}).`,
                meta: { ...view(saved) },
            });
            return res.json({ settings: view(saved) });
        }),
    );

    router.post(
        "/api/team/alerts/test",
        auth(async (req, res) => {
            const teamId = requireTeam(req, res);
            if (!teamId || !requireRole(req, res, "admin")) return;
            if (!testGuard(req, res)) return;

            const channel = String((req.body as { channel?: unknown } | undefined)?.channel ?? "");
            if (!["email", "slack", "discord"].includes(channel)) {
                res.status(422);
                return res.json({ error: "Choose email, Slack or Discord." });
            }
            try {
                await Alerts.test(teamId, channel as AlertChannel, Number(req.user!.userId));
                return res.json({ ok: true });
            } catch (error) {
                console.error(`[alerts] test ${channel}:`, error instanceof Error ? error.message : error);
                res.status(502);
                return res.json({
                    error: channel === "email" ? "The test email couldn't be sent. Try again in a moment." : error instanceof Error ? error.message : "The test couldn't be sent.",
                });
            }
        }),
    );
}
