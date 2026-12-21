/**
 * The parts of alerts that need no database or network: reading what a server
 * reports about its backups and certificates, deciding whether that (or a server
 * that doesn't answer) deserves an alert, and writing the messages. Alerts.ts
 * and ServerMonitor.ts do the rest.
 */

import { q } from "./Shell.js";
import { cronOf, dirOf, logOf, scriptOf } from "./BackupScript.js";
import { lastRuns, offsetMinutes } from "./CronSchedule.js";

export type AlertEvent = "deploy" | "backup" | "ssl" | "server" | "site" | "resource";

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

// ---- webhooks ----

/**
 * Only real Slack and Discord webhook addresses are accepted. Flux posts to
 * whatever is saved here from its own network, so a free-form URL would let a
 * team reach internal services through it.
 */
const SLACK_URL = /^https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9_\/-]{10,200}$/;
const DISCORD_URL = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/(?:v\d{1,2}\/)?webhooks\/\d{5,25}\/[A-Za-z0-9_-]{20,120}$/;

export function webhookProblem(kind: "slack" | "discord", url: string): string {
    if (kind === "slack") {
        return SLACK_URL.test(url) ? "" : "That isn't a Slack webhook address. It starts with https://hooks.slack.com/services/.";
    }
    return DISCORD_URL.test(url) ? "" : "That isn't a Discord webhook address. It starts with https://discord.com/api/webhooks/.";
}

export interface AlertText {
    title: string;
    message: string;
    url: string;
}

export function slackBody(a: AlertText) {
    const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return { text: `*${esc(a.title)}*\n${esc(a.message)}\n<${a.url}|Open in Tylix Flux>`, unfurl_links: false };
}

export function discordBody(a: AlertText) {
    // Log output can hold anything: no @everyone, and no markdown.
    const plain = (t: string) => t.replace(/([\\*_~`|>[\]#])/g, "\\$1");
    return {
        username: "Tylix Flux",
        allowed_mentions: { parse: [] as string[] },
        embeds: [{ title: plain(a.title).slice(0, 250), description: plain(a.message).slice(0, 3500), url: a.url, color: 0xe0393f }],
    };
}

// ---- what a server reports ----

/**
 * Prints the server's clock, when it started and whether cron runs; for each
 * backup, whether its schedule is installed, its newest file, its recent log
 * lines and whether it is running; and for each site, when the certificate nginx
 * uses expires. Reads only.
 */
export function reportScript(backupIds: number[], sites: { id: number; domain: string }[]): string {
    const lines = ["set +e"];
    if (backupIds.length > 0) {
        lines.push(
            `echo "@clock $(date +%s) $(date +%z) $(sed -n 's/^btime //p' /proc/stat)"`,
            `if pgrep -x 'cron|crond' >/dev/null 2>&1; then echo "@cron up"; else echo "@cron down"; fi`,
        );
    }
    for (const id of backupIds) {
        const log = logOf(id);
        lines.push(
            `if $SUDO test -f ${cronOf(id)} && $SUDO test -x ${scriptOf(id)}; then echo "@installed ${id}"; fi`,
            `NEWEST="$($SUDO find ${dirOf(id)} -maxdepth 1 \\( -name '*.sql.gz' -o -name '*.tar.gz' \\) ! -name '*.before-restore.sql.gz' -printf '%T@\\n' 2>/dev/null | sort -rn | head -n 1 | cut -d. -f1)"`,
            `if [ -n "$NEWEST" ]; then echo "@newest ${id} $NEWEST"; fi`,
            `if pgrep -f '^/bin/bash ${scriptOf(id)}$' >/dev/null 2>&1; then echo "@backup ${id} busy"; else echo "@backup ${id} idle"; fi`,
            // The log is rotated weekly: a run from just before that is in the previous file.
            `{ $SUDO zcat -f ${log}.1.gz; $SUDO cat ${log}; } 2>/dev/null | grep -E '^\\[[0-9-]+ [0-9:]+\\] ' | tail -n 200`,
        );
    }
    for (const site of sites) {
        lines.push(
            `CERT="$($SUDO sed -n 's/^[[:space:]]*ssl_certificate[[:space:]]\\{1,\\}\\([^;]*\\);.*/\\1/p' ${q(`/etc/nginx/sites-available/${site.domain}.conf`)} 2>/dev/null | head -n 1 | tr -d "\\"'")"`,
            `END=""; if [ -n "$CERT" ]; then END="$($SUDO openssl x509 -enddate -noout -in "$CERT" 2>/dev/null | cut -d= -f2)"; fi`,
            `if [ -n "$END" ]; then echo "@cert ${site.id} $(date -u -d "$END" +%s)"; fi`,
        );
    }
    lines.push("exit 0");
    return lines.join("\n");
}

/** The latest run in a backup's log. */
export interface BackupRun {
    /** When it started, in the server's own time: "2026-12-19 02:00:01". */
    started: string;
    outcome: "ok" | "failed" | "unfinished";
    /** The lines that say what went wrong. */
    problems: string[];
}

export interface BackupReport {
    busy: boolean;
    run: BackupRun | null;
    /** The latest sign that it ran: its newest log line or file (epoch ms), or 0. */
    lastSeen: number;
    /** Whether its script and its file in /etc/cron.d are there. */
    installed: boolean;
}

export interface ServerReport {
    /** The server's clock and UTC offset (minutes), and when it started. */
    now: number;
    offset: number;
    bootedAt: number;
    cronUp: boolean;
    backups: Map<number, BackupReport>;
    /** Site id to expiry (epoch ms). */
    certs: Map<number, number>;
}

function latestRun(lines: string[]): BackupRun | null {
    let run: BackupRun | null = null;
    for (const line of lines) {
        const m = /^\[([\d-]+ [\d:]+)\] (.*)$/.exec(line);
        if (!m) continue;
        const text = m[2].trim();
        if (text === "Backup started.") run = { started: m[1], outcome: "unfinished", problems: [] };
        else if (!run) continue;
        else if (text === "Backup finished.") run.outcome = "ok";
        else if (text === "Backup finished with errors.") run.outcome = "failed";
        else if (/FAILED to (dump|archive)|upload failed|upload skipped|couldn't/i.test(text)) run.problems.push(text);
    }
    return run;
}

/** The time of the newest log line. The log is in the server's own time. */
function latestLine(lines: string[], offset: number): number {
    let latest = 0;
    for (const line of lines) {
        const m = /^\[(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})\] /.exec(line);
        const at = m ? Date.parse(`${m[1]}T${m[2]}Z`) - offset * MINUTE_MS : NaN;
        if (at > latest) latest = at;
    }
    return latest;
}

export function parseReport(stdout: string): ServerReport {
    const report: ServerReport = { now: 0, offset: 0, bootedAt: 0, cronUp: true, backups: new Map(), certs: new Map() };
    const installed = new Set<number>();
    const newest = new Map<number, number>();
    let current: { id: number; busy: boolean; lines: string[] } | null = null;
    const close = () => {
        if (current) {
            report.backups.set(current.id, {
                busy: current.busy,
                run: latestRun(current.lines),
                lastSeen: Math.max(latestLine(current.lines, report.offset), newest.get(current.id) ?? 0),
                installed: installed.has(current.id),
            });
        }
        current = null;
    };
    for (const line of stdout.split("\n")) {
        const clock = /^@clock (\d+) ([+-]\d{4}) (\d*)$/.exec(line);
        const file = /^@(installed|newest) (\d+)(?: (\d+))?$/.exec(line);
        if (clock) {
            report.now = Number(clock[1]) * 1000;
            report.offset = offsetMinutes(clock[2]);
            report.bootedAt = Number(clock[3]) * 1000;
            continue;
        }
        if (line === "@cron down") {
            report.cronUp = false;
            continue;
        }
        if (file) {
            close();
            if (file[1] === "installed") installed.add(Number(file[2]));
            else newest.set(Number(file[2]), Number(file[3]) * 1000);
            continue;
        }
        const b = /^@backup (\d+) (busy|idle)$/.exec(line);
        const c = /^@cert (\d+) (\d+)$/.exec(line);
        if (b) {
            close();
            current = { id: Number(b[1]), busy: b[2] === "busy", lines: [] };
        } else if (c) {
            close();
            report.certs.set(Number(c[1]), Number(c[2]) * 1000);
        } else if (current) {
            (current as { lines: string[] }).lines.push(line);
        }
    }
    close();
    return report;
}

// ---- backups that never ran ----

/** How late a run may be before it counts as missed. Covers a clock change, too. */
const LATE_MS = 90 * MINUTE_MS;

/**
 * The run that should have happened and didn't (epoch ms), or null.
 *
 * `lastSeen` is the latest sign of life (or when the backup was made). It must be
 * older than the run that was due, and also older than one whole interval: after
 * a change of timezone cron keeps the old one until it restarts, so a daily
 * backup can run every day at another hour than the schedule seems to say.
 */
export function missedRun(schedule: string, lastSeen: number, now: number, offset: number): number | null {
    const [due, before] = lastRuns(schedule, now - LATE_MS, offset, 2);
    if (due === undefined || before === undefined) return null;
    if (lastSeen >= due - 65 * MINUTE_MS) return null;
    return now - lastSeen > due - before + LATE_MS ? due : null;
}

// ---- servers that don't answer ----

/** Why Flux couldn't log in: no answer, its key was refused, or another machine answered. */
export type Failure = "network" | "login" | "hostkey";

export function failureOf(stderr: string, hostKeyMismatch: boolean): Failure {
    if (hostKeyMismatch) return "hostkey";
    if (/permission denied|too many authentication failures|password (?:has )?expired|account (?:has )?expired|currently not available/i.test(stderr)) return "login";
    return "network";
}

export interface Health {
    /** The first failed check of this outage (epoch ms), 0 when the server answers. */
    downSince: number;
    failedAt: number;
    failures: number;
    /** Whether the team was told. */
    alerted: boolean;
}

export const HEALTHY: Health = { downSince: 0, failedAt: 0, failures: 0, alerted: false };
const DOWN_CHECKS = 3;
const DOWN_FOR_MS = 5 * MINUTE_MS;
/** Failures further apart than this aren't in a row: Flux wasn't looking in between. */
const ROW_MS = 15 * MINUTE_MS;

/** The state after one more check. `down`: it is certain by now. `back`: an outage the team knows of is over. */
export function nextHealth(prev: Health, answered: boolean, now: number): { health: Health; down: boolean; back: boolean } {
    if (answered) return { health: { ...HEALTHY }, down: false, back: prev.alerted };

    const sameOutage = prev.failures > 0 && (prev.alerted || now - prev.failedAt <= ROW_MS);
    const health: Health = sameOutage
        ? { ...prev, failedAt: now, failures: prev.failures + 1 }
        : { downSince: now, failedAt: now, failures: 1, alerted: false };
    return { health, down: health.failures >= DOWN_CHECKS && now - health.downSince >= DOWN_FOR_MS, back: false };
}

// ---- messages ----

const atUtc = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;

export function duration(ms: number): string {
    const minutes = Math.max(1, Math.round(ms / MINUTE_MS));
    if (minutes < 60) return plural(minutes, "minute");
    if (minutes < 48 * 60) {
        const rest = minutes % 60;
        return plural(Math.floor(minutes / 60), "hour") + (rest ? ` ${plural(rest, "minute")}` : "");
    }
    const hours = Math.floor(minutes / 60);
    return plural(Math.floor(hours / 24), "day") + (hours % 24 ? ` ${plural(hours % 24, "hour")}` : "");
}

export function serverDownText(name: string, address: string, why: Failure, since: number): { title: string; message: string } {
    const common = `First noticed at ${atUtc(since)}. While this lasts, Flux can't deploy to the server or check its backups. You'll get a message when it's back.`;
    if (why === "login") {
        return {
            title: `Can't log in to server: ${name}`,
            message: `${name} (${address}) is running, but it refuses Flux's SSH key. The key may have been removed from the server, or the user changed.\n${common}`,
        };
    }
    if (why === "hostkey") {
        return {
            title: `Server's identity changed: ${name}`,
            message: `The machine at ${address} isn't using the host key Flux saved for ${name}, so Flux won't connect. That's normal after a reinstall. If you didn't reinstall it, find out why before you trust the new key in the server's settings.\n${common}`,
        };
    }
    return {
        title: `Server not responding: ${name}`,
        message: `${name} (${address}) doesn't answer over SSH. It may be off, overloaded, or behind a firewall or network problem. Your sites may still be up: check one, then the server in your provider's console.\n${common}`,
    };
}

export function serverBackText(name: string, downMs: number): { title: string; message: string } {
    return { title: `Server is back: ${name}`, message: `Flux can log in to ${name} again, after about ${duration(downMs)}.` };
}

/** Why a website doesn't work (SiteProbe.SiteFailure), in a sentence. */
export function siteReason(why: string, status: number): string {
    if (why === "dns") return "Its domain doesn't resolve. Check its DNS records, and that the domain hasn't expired.";
    if (why === "private") return "Its domain points at a private address, which visitors can't reach. Check its DNS records.";
    if (why === "certificate") return "Its SSL certificate isn't valid, so browsers warn visitors away. Check the site's SSL page.";
    if (why === "timeout") return "It didn't answer within 15 seconds. The app may be overloaded or stuck, or a firewall is in the way.";
    if (why === "refused") return "Nothing answers at its address. The web server may be stopped, or the domain points somewhere else.";
    if (status === 502 || status === 503 || status === 504) {
        return `It answers with error ${status}: the web server runs, but the app behind it doesn't respond. Check the site's logs, and whether the app is running.`;
    }
    return `It answers with error ${status}. The site's logs usually say why.`;
}

export function siteDownText(domain: string, why: string, status: number, since: number): { title: string; message: string } {
    return {
        title: `Site is down: ${domain}`,
        message: `${siteReason(why, status)}\nFirst noticed at ${atUtc(since)}. You'll get a message when it's back.`,
    };
}

export function siteBackText(domain: string, downMs: number): { title: string; message: string } {
    return { title: `Site is back: ${domain}`, message: `${domain} works again, after about ${duration(downMs)}.` };
}

export function missedText(
    b: { name: string; server: string; due: number; lastSeen: number; offset: number; hasRun: boolean },
    server: { installed: boolean; cronUp: boolean; bootedAt: number },
): { title: string; message: string } {
    const local = (ms: number) => new Date(ms + b.offset * MINUTE_MS).toISOString().slice(0, 16).replace("T", " ");
    const why = !server.installed
        ? "Its schedule or script is no longer on the server. Delete this backup and create it again; its files stay on the server."
        : !server.cronUp
          ? "Cron, which starts backups, isn't running on the server. Start it with: systemctl enable --now cron"
          : server.bootedAt > b.due
            ? "The server was off or restarting at that time. The next run should start as usual; select Run now if you don't want to wait."
            : "The schedule and cron both look fine, so check the server's cron log (journalctl -u cron), then select Run now.";
    return {
        title: `Backup didn't run: ${b.name}`,
        message:
            `It should have run at ${local(b.due)} (server time) on ${b.server}, but it didn't start. ` +
            (b.hasRun ? `It last ran at ${local(b.lastSeen)}.` : "It has never run.") +
            `\n${why}`,
    };
}

/** How close to expiry a certificate is: 14 or 3 days or less, expired (0), or null when there's time. */
export function sslStage(expiresAt: number, now: number): 14 | 3 | 0 | null {
    const left = expiresAt - now;
    if (left <= 0) return 0;
    if (left <= 3 * DAY_MS) return 3;
    if (left <= 14 * DAY_MS) return 14;
    return null;
}

export function sslText(domain: string, mode: string, expiresAt: number, now: number): { title: string; message: string } {
    const date = new Date(expiresAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
    const days = Math.ceil((expiresAt - now) / DAY_MS);
    const advice =
        mode === "letsencrypt"
            ? "Let's Encrypt certificates normally renew themselves well before this, so the renewal is probably failing. Check that the domain still points at the server and that port 80 is open."
            : "This is a certificate you installed yourself, so it doesn't renew by itself. Install a new one on the site's SSL page.";
    if (expiresAt <= now) {
        return { title: `SSL certificate expired: ${domain}`, message: `The certificate for ${domain} expired on ${date}. Browsers now warn visitors away. ${advice}` };
    }
    return {
        title: `SSL certificate expires in ${days} ${days === 1 ? "day" : "days"}: ${domain}`,
        message: `The certificate for ${domain} expires on ${date}. ${advice}`,
    };
}

export function backupText(name: string, server: string, run: BackupRun): { title: string; message: string } {
    if (run.outcome === "unfinished") {
        return {
            title: `Backup stopped before it finished: ${name}`,
            message: `The run that started at ${run.started} (server time) on ${server} never finished. The server may have restarted or run out of disk space. Open the backup's log for details.`,
        };
    }
    const shown = run.problems.slice(0, 5);
    const more = run.problems.length - shown.length;
    return {
        title: `Backup failed: ${name}`,
        message:
            `The run that started at ${run.started} (server time) on ${server} finished with errors.` +
            (shown.length > 0 ? `\n${shown.join("\n")}` : "") +
            (more > 0 ? `\n...and ${more} more.` : ""),
    };
}

/** The reason a deploy log gives for the failure: its last "FAILED: ..." line. */
export function deployReason(log: string): string {
    const lines = log.split("\n").filter((l) => l.startsWith("FAILED: "));
    return (lines[lines.length - 1] ?? "").slice("FAILED: ".length).trim().slice(0, 400);
}

export function deployText(d: {
    domain: string;
    server: string;
    branch: string;
    commit: string;
    commitMessage: string;
    reason: string;
}): { title: string; message: string } {
    const commit = d.commit ? `, commit ${d.commit.slice(0, 7)}${d.commitMessage ? ` (${d.commitMessage.split("\n")[0].slice(0, 100)})` : ""}` : "";
    return {
        title: `Deploy failed: ${d.domain}`,
        message: `On ${d.server}${d.branch ? `, branch ${d.branch}` : ""}${commit}.` + (d.reason ? `\n${d.reason}` : ""),
    };
}
