/**
 * The parts of alerts that need no database or network: reading what a server
 * reports about its backups and certificates, deciding whether that deserves an
 * alert, and writing the messages. Alerts.ts does the rest.
 */

import { q } from "./Shell.js";
import { logOf, scriptOf } from "./BackupScript.js";

export type AlertEvent = "deploy" | "backup" | "ssl";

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
 * Prints, for each backup, its recent log lines and whether it is running, and
 * for each site, when the certificate nginx uses expires. Reads only.
 */
export function reportScript(backupIds: number[], sites: { id: number; domain: string }[]): string {
    const lines = ["set +e"];
    for (const id of backupIds) {
        const log = logOf(id);
        lines.push(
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

export interface ServerReport {
    backups: Map<number, { busy: boolean; run: BackupRun | null }>;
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
        else if (/FAILED to dump|upload failed|upload skipped|couldn't/i.test(text)) run.problems.push(text);
    }
    return run;
}

export function parseReport(stdout: string): ServerReport {
    const report: ServerReport = { backups: new Map(), certs: new Map() };
    let current: { id: number; busy: boolean; lines: string[] } | null = null;
    const close = () => {
        if (current) report.backups.set(current.id, { busy: current.busy, run: latestRun(current.lines) });
        current = null;
    };
    for (const line of stdout.split("\n")) {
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

// ---- messages ----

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
