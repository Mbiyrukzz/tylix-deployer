/**
 * Alerts: tells a team by email, Slack or Discord when a deploy fails, a backup
 * fails or never runs, a server can't be reached or runs out of disk, memory or
 * CPU, a website is down, or an SSL certificate is about to expire.
 *
 * Each team's choices are one alert_settings row (no row: every event, by
 * email to the owner and admins). An alert is a row in `alerts` with a unique
 * key, which is both the history the page shows and the queue it is sent from.
 *
 * ONE LOOP (start), in whichever process holds the "alerts" lease:
 *   every TICK_MS
 *     - deployments that failed in the last hour get an alert. Reading the rows
 *       catches every way a deploy can fail, also when its process died.
 *     - waiting alerts are sent. A recipient that fails is tried again later
 *       (RETRY_MS); the ones that already have it are not sent it twice.
 *   every MONITOR_MS
 *     - servers that are due get a login attempt (ServerMonitor), which also
 *       reads their disk, memory and CPU (ResourceMonitor), then websites that
 *       are due get a request (SiteMonitor).
 *   every CHECK_MS
 *     - one read-only SSH call per server that has backups (CERT_ONLY_MS for
 *       servers that only have certificates) reads the backup logs and the
 *       certificates nginx uses. Backups run from the server's own cron and
 *       certbot renews there, so Flux doesn't hear about either otherwise. A
 *       backup that left no trace since it was due was missed. The expiry date
 *       saved on the site is brought up to date on the way.
 *
 * Not covered: a backup run that hangs without ending.
 *
 * TYLIX_ALERTS=off keeps this process from running the loop.
 */

import { randomBytes } from "node:crypto";
import { Alert, type AlertAttributes } from "../models/Alert.js";
import { AlertSetting, type AlertSettingAttributes } from "../models/AlertSetting.js";
import { Deployment } from "../models/Deployment.js";
import { Server } from "../models/Server.js";
import { ServerBackup } from "../models/ServerBackup.js";
import { Site } from "../models/Site.js";
import { Team } from "../models/Team.js";
import { TeamMember } from "../models/TeamMember.js";
import { User } from "../models/User.js";
import { sendAlertEmail } from "../mail/mailer.js";
import {
    backupText, deployReason, deployText, discordBody, missedRun, missedText, parseReport, reportScript, slackBody, sslStage, sslText,
    type AlertEvent, type AlertText, type BackupReport, type ServerReport,
} from "./AlertRules.js";
import { mayRunBackgroundWork } from "./BackgroundWork.js";
import { DEFAULT_THRESHOLDS, thresholdsOf, type Thresholds } from "./ResourceRules.js";
import { CryptoService } from "./CryptoService.js";
import { parseTime } from "./DeployState.js";
import { Lease } from "./Lease.js";
import { createMask } from "./SecretMask.js";
import { ServerMonitor } from "./ServerMonitor.js";
import { SiteMonitor } from "./SiteMonitor.js";
import { serverTarget, shellScript } from "./Shell.js";
import { sshExec } from "./Ssh.js";
import { teamIdOfRow } from "./TeamScope.js";

const TICK_MS = 15_000;
const LEASE_TTL_MS = 60_000;
const MONITOR_MS = 60_000;
const CHECK_MS = 30 * 60_000;
const CERT_ONLY_MS = 12 * 60 * 60_000;
/** The first server check after a start, so a restart isn't a burst of SSH calls. */
const FIRST_CHECK_MS = 60_000;
/** Servers checked at the same time. */
const CHECK_AT_ONCE = 5;
/** How far back a failed deploy is still news (Flux may have been down). */
const DEPLOY_WINDOW_MS = 60 * 60_000;
/** A backup that keeps failing is mentioned about once a day, not at every run. */
const BACKUP_REPEAT_MS = 20 * 60 * 60_000;
/** Waits between attempts. After the last one the alert is marked failed. */
const RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
const KEEP_MS = 90 * 24 * 60 * 60_000;
const SEND_TIMEOUT_MS = 10_000;

const DOMAIN = /^[A-Za-z0-9*][A-Za-z0-9.-]{0,252}$/;
const s = (v: unknown) => String(v ?? "");
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface AlertSettings {
    email: boolean;
    deploy: boolean;
    backup: boolean;
    ssl: boolean;
    server: boolean;
    site: boolean;
    resource: boolean;
    /** When disk, memory and CPU count as high. 0 turns one off. */
    limits: Thresholds;
    slack: string;
    discord: string;
}
export type AlertChannel = "email" | "slack" | "discord";

/** A send that can't work however often it is tried (a deleted webhook). */
class PermanentError extends Error {}

function mailConfig() {
    return {
        driver: (process.env.MAIL_DRIVER === "smtp" ? "smtp" : "log") as "log" | "smtp",
        from: process.env.MAIL_FROM || "noreply@example.com",
        host: process.env.MAIL_HOST || "",
        port: Number(process.env.MAIL_PORT) || 587,
        user: process.env.MAIL_USER || "",
        password: process.env.MAIL_PASSWORD || "",
        secure: process.env.MAIL_SECURE === "true",
    };
}

const appUrl = () => s(process.env.APP_URL || "http://localhost:3000").replace(/\/+$/, "");

function decrypted(value: unknown): string {
    if (!value) return "";
    try {
        return CryptoService.decrypt(s(value));
    } catch {
        return "";
    }
}

async function postJson(name: string, url: string, body: unknown): Promise<void> {
    let status: number;
    try {
        const r = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
            redirect: "error",
            signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
        status = r.status;
    } catch {
        // The error can contain the address, which is a secret.
        throw new Error(`Couldn't reach ${name}.`);
    }
    if (status >= 200 && status < 300) return;
    if (status === 429 || status >= 500) throw new Error(`${name} answered HTTP ${status}.`);
    throw new PermanentError(`${name} no longer accepts this webhook (HTTP ${status}). Connect it again.`);
}

/** The people who get a team's alerts: its owner and admins, with a verified address and an active account. */
async function recipientsOf(teamId: number): Promise<{ id: number; email: string; name: string }[]> {
    const members = (await TeamMember.query().where("team_id", teamId).get()) as unknown as { user_id: number; role: string }[];
    const out: { id: number; email: string; name: string }[] = [];
    for (const m of members) {
        if (m.role !== "owner" && m.role !== "admin") continue;
        const user = await User.find(m.user_id);
        if (user && User.isEmailVerified(user) && !User.isDeactivated(user)) {
            out.push({ id: Number(user.id), email: user.email, name: s(user.name) });
        }
    }
    return out;
}

async function emailTo(teamId: number, person: { email: string; name: string }, text: AlertText): Promise<void> {
    const team = (await Team.find(teamId)) as { name?: string } | null;
    await sendAlertEmail(
        person.email,
        { name: person.name, team: s(team?.name) || "Your team", ...text, settingsUrl: `${appUrl()}/settings/alerts` },
        mailConfig(),
    );
}

const runnerId = `${process.pid}-${randomBytes(3).toString("hex")}`;
const lease = new Lease("alerts", runnerId, LEASE_TTL_MS);
let started = false;
let ticking = false;
let checking = false;
let nextCheck = 0;
let monitoring = false;
let nextMonitor = 0;
let lastPrune = 0;
/** When each server was last read, for the servers that only have certificates. */
const lastRead = new Map<number, number>();
/** Runs seen started but not running: reported if they still look that way at the next check. */
const suspects = new Map<number, string>();

export const Alerts = {
    async settingsOf(teamId: number): Promise<AlertSettings> {
        const row = (await AlertSetting.query().where("team_id", teamId).first()) as AlertSettingAttributes | null;
        if (!row) {
            return { email: true, deploy: true, backup: true, ssl: true, server: true, site: true, resource: true, limits: { ...DEFAULT_THRESHOLDS }, slack: "", discord: "" };
        }
        return {
            email: Number(row.email) === 1,
            deploy: Number(row.on_deploy) === 1,
            backup: Number(row.on_backup) === 1,
            ssl: Number(row.on_ssl) === 1,
            server: Number(row.on_server) === 1,
            site: Number(row.on_site) === 1,
            // Rows saved before this column existed have it from its default (1).
            resource: Number(row.on_resource ?? 1) === 1,
            limits: thresholdsOf(row),
            slack: decrypted(row.slack_url),
            discord: decrypted(row.discord_url),
        };
    },

    async save(teamId: number, change: Partial<AlertSettings>): Promise<AlertSettings> {
        const next = { ...(await Alerts.settingsOf(teamId)), ...change };
        const data = {
            email: next.email ? 1 : 0,
            on_deploy: next.deploy ? 1 : 0,
            on_backup: next.backup ? 1 : 0,
            on_ssl: next.ssl ? 1 : 0,
            on_server: next.server ? 1 : 0,
            on_site: next.site ? 1 : 0,
            on_resource: next.resource ? 1 : 0,
            disk_pct: next.limits.disk,
            mem_pct: next.limits.mem,
            cpu_pct: next.limits.cpu,
            slack_url: next.slack ? CryptoService.encrypt(next.slack) : null,
            discord_url: next.discord ? CryptoService.encrypt(next.discord) : null,
        };
        const row = (await AlertSetting.query().where("team_id", teamId).first()) as { id: number } | null;
        if (row) await AlertSetting.update(row.id, data);
        else await AlertSetting.create({ team_id: teamId, ...data });
        return next;
    },

    async recent(teamId: number, limit = 20): Promise<AlertAttributes[]> {
        return (await Alert.query().where("team_id", teamId).orderBy("id", "DESC").limit(limit).get()) as unknown as AlertAttributes[];
    },

    /** Sends a test message. Email goes only to the person asking. Throws with a readable message. */
    async test(teamId: number, channel: AlertChannel, userId: number): Promise<void> {
        const text: AlertText = {
            title: "Test alert from Tylix Flux",
            message: "Alerts about your websites, servers, deploys, backups and SSL certificates will arrive here.",
            url: `${appUrl()}/settings/alerts`,
        };
        if (channel === "email") {
            const user = await User.find(userId);
            if (!user) throw new PermanentError("Account not found.");
            return emailTo(teamId, { email: user.email, name: s(user.name) }, text);
        }
        const settings = await Alerts.settingsOf(teamId);
        if (channel === "slack") {
            if (!settings.slack) throw new PermanentError("Connect Slack first.");
            return postJson("Slack", settings.slack, slackBody(text));
        }
        if (!settings.discord) throw new PermanentError("Connect Discord first.");
        return postJson("Discord", settings.discord, discordBody(text));
    },

    /**
     * Queues an alert, unless the team turned this event (or every channel) off
     * ("off") or already has one with this key ("exists").
     */
    async raise(a: { teamId: number; event: AlertEvent; subject: string; key: string; title: string; message: string; path: string }): Promise<"queued" | "exists" | "off"> {
        if (!(a.teamId > 0)) return "off";
        const settings = await Alerts.settingsOf(a.teamId);
        if (!settings[a.event] || !(settings.email || settings.slack || settings.discord)) return "off";
        const exists = async () => Boolean(await Alert.query().select("id").where("dedupe_key", a.key).first());
        if (await exists()) return "exists";
        try {
            await Alert.create({
                team_id: a.teamId,
                event: a.event,
                subject: a.subject,
                dedupe_key: a.key,
                title: a.title.slice(0, 250),
                message: a.message,
                path: a.path,
                status: "pending",
                attempts: 0,
                next_attempt_at: 0,
                deliveries: "{}",
                error: "",
            });
            return "queued";
        } catch (error) {
            if (await exists()) return "exists"; // another process was first
            throw error;
        }
    },

    // ---- finding problems ----

    async checkDeploys(now = Date.now()): Promise<void> {
        const rows = (await Deployment.query()
            .select("id", "site_id", "user_id", "team_id", "branch", "commit_sha", "commit_message")
            .where("status", "failed")
            .where("finished_at", ">=", new Date(now - DEPLOY_WINDOW_MS).toISOString())
            .get()) as unknown as { id: number; site_id: number; user_id: number; team_id: number; branch: string; commit_sha: string; commit_message: string }[];
        if (rows.length === 0) return;

        const keys = rows.map((r) => `deploy:${r.id}`);
        const known = new Set(
            ((await Alert.query().select("dedupe_key").whereIn("dedupe_key", keys).get()) as unknown as { dedupe_key: string }[]).map((r) => r.dedupe_key),
        );
        const mask = createMask([]);
        for (const row of rows) {
            if (known.has(`deploy:${row.id}`)) continue;
            const site = (await Site.query().select("id", "domain", "server_id").where("id", row.site_id).first()) as
                | { id: number; domain: string; server_id: number }
                | null;
            if (!site) continue;
            const server = (await Server.find(site.server_id)) as { name?: string } | null;
            const full = (await Deployment.query().select("log").where("id", row.id).first()) as { log?: string } | null;
            const text = deployText({
                domain: site.domain,
                server: s(server?.name) || "its server",
                branch: s(row.branch),
                commit: s(row.commit_sha),
                commitMessage: s(row.commit_message),
                reason: deployReason(s(full?.log)),
            });
            await Alerts.raise({
                teamId: await teamIdOfRow(row),
                event: "deploy",
                subject: `site:${site.id}`,
                key: `deploy:${row.id}`,
                title: text.title,
                message: mask(text.message),
                path: `/servers/${site.server_id}/sites/${site.id}/deploy`,
            });
        }
    },

    /** Reads every server that is due. Never throws. */
    async checkServers(now = Date.now()): Promise<void> {
        // A backup before a deploy has no schedule to miss, and its failure is in the failed deploy's alert.
        const backups = ((await ServerBackup.all()) as unknown as (BackupRow & { server_id: number })[]).filter((b) => !Number(b.deploy_site_id));
        const sites = ((await Site.query()
            .select("id", "domain", "server_id", "ssl_mode", "ssl_status", "ssl_expires_at")
            .whereIn("ssl_mode", ["letsencrypt", "custom"])
            .get()) as unknown as SslSite[]).filter((x) => DOMAIN.test(x.domain));

        const ids = [...new Set([...backups, ...sites].map((r) => Number(r.server_id)))];
        const due = ids.filter(
            (id) => backups.some((b) => Number(b.server_id) === id) || now - (lastRead.get(id) ?? 0) >= CERT_ONLY_MS,
        );
        const work = due[Symbol.iterator]();
        await Promise.all(
            Array.from({ length: CHECK_AT_ONCE }, async () => {
                for (const id of work) {
                    try {
                        await Alerts.checkServer(
                            id,
                            backups.filter((b) => Number(b.server_id) === id),
                            sites.filter((x) => Number(x.server_id) === id),
                            now,
                        );
                    } catch (error) {
                        console.warn(`[alerts] couldn't check server ${id}:`, errorText(error));
                    }
                }
            }),
        );
    },

    async checkServer(id: number, backups: BackupRow[], sites: SslSite[], now: number): Promise<void> {
        const server = (await Server.find(id)) as
            | { id: number; user_id: number; team_id: number | null; name: string; host: string; port: number; ssh_user: string; ssh_key: string }
            | null;
        if (!server) return;
        const teamId = await teamIdOfRow(server);

        const r = await sshExec(serverTarget(server), shellScript({}, reportScript(backups.map((b) => b.id), sites)), 60_000);
        if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").pop() || "the server didn't answer.");
        lastRead.set(id, now);
        const report = parseReport(r.stdout);

        for (const b of backups) {
            const found = report.backups.get(Number(b.id));
            if (found) await Alerts.judgeBackup(b, found, report, { id, name: server.name, teamId }, now);
        }

        for (const site of sites) {
            const expires = report.certs.get(Number(site.id));
            if (!expires || site.ssl_status === "working") continue;

            // Certbot renewed it on the server: show the real date in Flux.
            if (Math.abs((parseTime(site.ssl_expires_at) || 0) - expires) > 60_000) {
                await Site.update(site.id, { ssl_expires_at: new Date(expires).toISOString().replace(".000Z", "Z") });
            }
            const stage = sslStage(expires, now);
            if (stage === null) continue;
            await Alerts.raise({
                teamId,
                event: "ssl",
                subject: `site:${site.id}`,
                key: `ssl:${site.id}:${expires / 1000}:${stage}`,
                ...sslText(site.domain, site.ssl_mode, expires, now),
                path: `/servers/${id}/sites/${site.id}/ssl`,
            });
        }
    },

    async judgeBackup(
        b: BackupRow,
        found: BackupReport,
        report: ServerReport,
        server: { id: number; name: string; teamId: number },
        now: number,
    ): Promise<void> {
        const subject = `backup:${b.id}`;
        const path = `/servers/${server.id}/backups`;
        const told = async () => {
            const last = (await Alert.query().select("created_at").where("subject", subject).orderBy("id", "DESC").first()) as
                | { created_at: unknown }
                | null;
            return last !== null && now - parseTime(last.created_at) < BACKUP_REPEAT_MS;
        };

        // No sign of it since it was due. Judged by the server's clock, which is cron's.
        const lastSeen = Math.max(found.lastSeen, parseTime(b.created_at) || 0);
        const due = found.busy || !report.now ? null : missedRun(b.schedule, lastSeen, report.now, report.offset);
        if (due !== null) {
            if (await told()) return;
            await Alerts.raise({
                teamId: server.teamId,
                event: "backup",
                subject,
                key: `backup:${b.id}:missed:${due}`,
                ...missedText(
                    { name: b.name, server: server.name, due, lastSeen: found.lastSeen, offset: report.offset, hasRun: found.lastSeen > 0 },
                    { installed: found.installed, cronUp: report.cronUp, bootedAt: report.bootedAt },
                ),
                path,
            });
            return;
        }

        const run = found.run;
        if (!run || run.outcome !== "unfinished" || found.busy) {
            suspects.delete(b.id);
        } else if (suspects.get(b.id) !== run.started) {
            // Maybe it started between the two things the server was asked: look again next time.
            suspects.set(b.id, run.started);
            return;
        }
        if (!run || run.outcome === "ok" || (run.outcome === "unfinished" && found.busy)) return;
        if (await told()) return;

        await Alerts.raise({
            teamId: server.teamId,
            event: "backup",
            subject,
            key: `backup:${b.id}:${run.started}`,
            ...backupText(b.name, server.name, run),
            path,
        });
    },

    // ---- sending ----

    async deliverDue(now = Date.now()): Promise<void> {
        const rows = (await Alert.query()
            .where("status", "pending")
            .where("next_attempt_at", "<=", now)
            .orderBy("id", "ASC")
            .limit(50)
            .get()) as unknown as AlertAttributes[];
        for (const row of rows) {
            if (!lease.holding) return;
            try {
                await Alerts.deliver(row, now);
            } catch (error) {
                console.error(`[alerts] alert ${row.id}:`, errorText(error));
            }
        }
    },

    async deliver(row: AlertAttributes, now = Date.now()): Promise<void> {
        const teamId = Number(row.team_id);
        const settings = await Alerts.settingsOf(teamId);
        const text: AlertText = { title: row.title, message: row.message, url: appUrl() + row.path };

        const targets: { key: string; name: string; send: () => Promise<void> }[] = [];
        if (settings.email) {
            for (const person of await recipientsOf(teamId)) {
                targets.push({ key: `email:${person.id}`, name: "Email", send: () => emailTo(teamId, person, text) });
            }
        }
        if (settings.slack) targets.push({ key: "slack", name: "Slack", send: () => postJson("Slack", settings.slack, slackBody(text)) });
        if (settings.discord) targets.push({ key: "discord", name: "Discord", send: () => postJson("Discord", settings.discord, discordBody(text)) });

        let done: Record<string, string> = {};
        try {
            done = JSON.parse(row.deliveries || "{}");
        } catch {
            done = {};
        }
        let retry = false;
        const errors = new Set<string>();
        for (const t of targets) {
            if (done[t.key] === "sent") continue;
            if (done[t.key]) {
                errors.add(done[t.key]);
                continue;
            }
            try {
                await t.send();
                done[t.key] = "sent";
                await Alert.update(row.id, { deliveries: JSON.stringify(done) });
            } catch (error) {
                // A mail server's own words can name people's addresses: keep them in the log.
                const message = t.name === "Email" ? "The email couldn't be sent." : errorText(error);
                if (t.name === "Email") console.error(`[alerts] email for alert ${row.id}:`, errorText(error));
                errors.add(message);
                if (error instanceof PermanentError) done[t.key] = message;
                else retry = true;
            }
        }
        if (targets.length === 0) errors.add("Nobody to send it to: no channel is on, or no admin has a verified email address.");

        const attempts = Number(row.attempts) + 1;
        const again = retry && attempts <= RETRY_MS.length;
        const reached = Object.values(done).includes("sent");
        await Alert.update(row.id, {
            status: again ? "pending" : errors.size === 0 ? "sent" : reached ? "partial" : "failed",
            attempts,
            next_attempt_at: again ? now + RETRY_MS[attempts - 1] : 0,
            deliveries: JSON.stringify(done),
            error: [...errors].join(" ").slice(0, 500),
        });
    },

    // ---- the loop ----

    async tick(): Promise<void> {
        if (ticking || !lease.holding) return;
        ticking = true;
        try {
            await Alerts.checkDeploys();
            await Alerts.deliverDue();

            const now = Date.now();
            if (now - lastPrune > 24 * 60 * 60_000) {
                lastPrune = now;
                await Alert.query().where("created_at", "<", new Date(now - KEEP_MS).toISOString()).delete();
            }
            // Both in the background: a slow server must not hold up sending.
            if (now >= nextMonitor && !monitoring) {
                nextMonitor = now + MONITOR_MS;
                monitoring = true;
                // Servers first: their state decides whether a site's outage needs an alert of its own.
                void ServerMonitor.check(Alerts.raise)
                    .catch((error) => console.error("[monitor] server check failed:", errorText(error)))
                    .then(() => SiteMonitor.check(Alerts.raise))
                    .catch((error) => console.error("[monitor] site check failed:", errorText(error)))
                    .finally(() => {
                        monitoring = false;
                    });
            }
            if (now >= nextCheck && !checking) {
                nextCheck = now + CHECK_MS;
                checking = true;
                void Alerts.checkServers()
                    .catch((error) => console.error("[alerts] server check failed:", errorText(error)))
                    .finally(() => {
                        checking = false;
                    });
            }
        } catch (error) {
            console.error("[alerts] loop failed:", errorText(error));
        } finally {
            ticking = false;
        }
    },

    /** Starts the loop once per process (routes/alerts.ts). */
    start(): void {
        if (started || String(process.env.TYLIX_ALERTS ?? "").toLowerCase() === "off" || !mayRunBackgroundWork()) return;
        started = true;
        nextCheck = Date.now() + FIRST_CHECK_MS;
        nextMonitor = nextCheck;
        // Renewed apart from the tick, which can take longer than the lease lasts.
        const hold = () => void lease.hold();
        hold();
        setInterval(hold, LEASE_TTL_MS / 4).unref?.();
        setInterval(() => void Alerts.tick(), TICK_MS).unref?.();
        // No signal handler: the lease lapses by itself, and exiting from here could
        // cut off the deploy runner while it records interrupted deployments.
    },
};

interface BackupRow {
    id: number;
    name: string;
    schedule: string;
    deploy_site_id?: number | null;
    created_at: unknown;
}

interface SslSite {
    id: number;
    domain: string;
    server_id: number;
    ssl_mode: string;
    ssl_status: string;
    ssl_expires_at: string;
}
