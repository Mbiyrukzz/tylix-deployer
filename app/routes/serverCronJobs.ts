/**
 * Cron jobs on a server (team-scoped). A server on another team answers 404.
 * Any member can list the jobs; creating, running, reading logs and deleting
 * need the admin role (they run commands as root over SSH).
 * Writes answer 402 while the team is view only (withBillingLock).
 */

import type { Router } from "@tylix/core";
import { Server } from "../models/Server.js";
import { ServerCronJob } from "../models/ServerCronJob.js";
import { CryptoService } from "../services/CryptoService.js";
import { sshExec, type SshTarget } from "../services/Ssh.js";

import { requireTeam, requireRole } from "../services/TeamScope.js";
import { withBillingLock } from "../services/BillingLock.js";
import { sq, logPath, checkSchedule, installScript, removeScript, userExists } from "../services/CronFiles.js";
import { describe, nextRuns, offsetMinutes } from "../services/CronSchedule.js";
type Handler = Parameters<Router["post"]>[1];
type Req = Parameters<Handler>[0];
type Res = Parameters<Handler>[1];

interface ServerRow {
    id: number; user_id: number; team_id: number | null; host: string; port: number; ssh_user: string; ssh_key: string;
    [key: string]: unknown;
}
interface CronRow {
    id: number; user_id: number; server_id: number; name: string; command: string;
    ssh_user: string; schedule: string; created_at: string;
    [key: string]: unknown;
}

const UNIX_USER = /^[a-z_][a-z0-9_-]{0,31}$/i;

function targetFor(server: ServerRow): SshTarget {
    return {
        host: server.host,
        port: Number(server.port),
        user: server.ssh_user,
        privateKey: CryptoService.decrypt(server.ssh_key),
        // The pinned host key, like every other SSH call (Shell.serverTarget).
        hostKey: (server as { ssh_host_key?: string | null }).ssh_host_key ?? null,
    };
}

/** /etc/cron.d is root-owned, so scripts run as root (via sudo when we aren't). */
function asRoot(connectUser: string, script: string): string {
    return `${connectUser === "root" ? "" : "sudo -n "}sh -c ${sq(script)}`;
}

async function ownedServer(req: Req, res: Res): Promise<ServerRow | null> {
    const teamId = requireTeam(req as any, res as any);
    if (!teamId) return null;

    const s = (await Server.find(req.params.id)) as ServerRow | null;
    if (!s || Number(s.team_id) !== teamId) {
        res.status(404);
        res.json({ error: "Server not found." });
        return null;
    }
    return s;
}

async function ownedJob(req: Req, res: Res, server: ServerRow): Promise<CronRow | null> {
    const j = (await ServerCronJob.find(req.params.cid)) as CronRow | null;
    if (!j || j.server_id !== server.id) {
        res.status(404);
        res.json({ error: "Cron job not found." });
        return null;
    }
    return j;
}


function validate(body: Record<string, unknown>) {
    const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
    const name = str(body.name);
    const command = str(body.command);
    const user = str(body.user);
    const schedule = checkSchedule(str(body.schedule).replace(/\s+/g, " "));

    // A newline would let someone add extra lines to the cron file.
    const hasControl = (v: string) => [...v].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);

    if (!name || name.length > 100 || hasControl(name)) return { error: "Give the job a name (100 characters or fewer)." };
    if (!command || command.length > 500 || hasControl(command)) return { error: "Command is required, on a single line (500 characters or fewer)." };
    if (!schedule) return { error: "Schedule must be five fields such as */5 * * * * (numbers, *, / , -) or one of @hourly, @daily, @weekly, @monthly, @yearly, @reboot." };
    if (!UNIX_USER.test(user)) return { error: "Choose a valid server user." };

    return { value: { name, command, user, schedule } };
}

/** Runs the command once, as the job's user, and always exits 0 so ssh errors stay distinguishable. */
function runScript(j: { command: string; user: string }): string {
    return [
        userExists(j.user),
        'command -v runuser >/dev/null 2>&1 || { echo "runuser is not available on this server." >&2; exit 6; }',
        `out=$(timeout 50 runuser -u ${sq(j.user)} -- /bin/bash -c ${sq(j.command)} 2>&1)`,
        "rc=$?",
        'printf "%s\\n" "$out" | tail -c 20000',
        'echo "--- exit code $rc"',
    ].join("\n");
}

export async function routes(router: Router, { auth: baseAuth }: { auth: (handler: Handler) => Handler }) {
    // Every POST, PUT, PATCH and DELETE below answers 402 while the team is view only.
    const auth = withBillingLock(baseAuth);

    // Admin-only: a route registered with write() answers 403 to a plain member.
    const write = (handler: Handler): Handler =>
        auth(async (req, res, next) => {
            if (!requireRole(req as any, res as any, "admin")) return;
            return handler(req, res, next);
        });

    router.get("/api/servers/:id/cron-jobs", auth(async (req, res) => {
        const server = await ownedServer(req, res);
        if (!server) return;

        const rows = ((await ServerCronJob.all()) as CronRow[])
            .filter((j) => j.server_id === server.id)
            .sort((a, b) => a.id - b.id)
            .map((j) => ({ ...j, schedule_text: describe(j.schedule) }));
        return res.json(rows);
    }));

    router.post("/api/servers/:id/cron-jobs", write(async (req, res) => {
        const server = await ownedServer(req, res);
        if (!server) return;

        const parsed = validate((req.body ?? {}) as Record<string, unknown>);
        if (!("value" in parsed) || !parsed.value) {
            res.status(422);
            return res.json({ error: "error" in parsed ? parsed.error : "Invalid cron job." });
        }
        const v = parsed.value;

        const job = (await ServerCronJob.create({
            user_id: req.user?.userId,
            server_id: server.id,
            name: v.name,
            command: v.command,
            ssh_user: v.user,
            schedule: v.schedule,
        })) as CronRow | null;

        if (!job) {
            res.status(500);
            return res.json({ error: "Could not save the cron job." });
        }

        const t = targetFor(server);
        const r = await sshExec(t, asRoot(t.user, installScript(job.id, v)), 60_000);

        if (r.code !== 0) {
            await ServerCronJob.delete(job.id);
            res.status(502);
            return res.json({ error: r.stderr.trim() || "Could not create the cron job on the server." });
        }

        res.status(201);
        return res.json(job);
    }));

    router.post("/api/servers/:id/cron-jobs/:cid/run", write(async (req, res) => {
        const server = await ownedServer(req, res);
        if (!server) return;
        const job = await ownedJob(req, res, server);
        if (!job) return;

        const t = targetFor(server);
        const r = await sshExec(t, asRoot(t.user, runScript({ command: job.command, user: job.ssh_user })), 60_000);

        if (r.code !== 0) {
            res.status(502);
            return res.json({ error: r.stderr.trim() || "Could not run the command on the server." });
        }
        return res.json({ output: r.stdout.trim() });
    }));

    // The job's log tail plus what the console needs around it: the server's
    // clock and timezone (cron reads the schedule in server time), when the
    // log was last written, whether the cron daemon runs, and the next runs.
    router.get("/api/servers/:id/cron-jobs/:cid/log", write(async (req, res) => {
        const server = await ownedServer(req, res);
        if (!server) return;
        const job = await ownedJob(req, res, server);
        if (!job) return;

        const lines = Math.min(Math.max(Number(req.query?.lines) || 200, 20), 2000);
        const script = [
            `f=${logPath(job.id)}`,
            'echo "@@now $(date +%s)"',
            'echo "@@tz $(date +%z) $(date +%Z)"',
            'if [ -f "$f" ]; then echo "@@mtime $(stat -c %Y "$f" 2>/dev/null)"; echo "@@size $(stat -c %s "$f" 2>/dev/null)"; fi',
            's=""; for u in cron crond; do s=$(systemctl is-active "$u" 2>/dev/null); [ "$s" = active ] && break; done',
            'echo "@@cron ${s:-unknown}"',
            'echo "@@log"',
            `tail -n ${lines} "$f" 2>/dev/null || true`,
        ].join("\n");

        const t = targetFor(server);
        const r = await sshExec(t, asRoot(t.user, script));
        if (r.code !== 0) {
            res.status(502);
            return res.json({ error: r.stderr.trim() || "Could not read the log." });
        }

        const out = r.stdout;
        const cut = out.indexOf("@@log\n");
        const head = cut === -1 ? out : out.slice(0, cut);
        const log = cut === -1 ? "" : out.slice(cut + 6).replace(/\s+$/, "");
        const meta: Record<string, string> = {};
        for (const line of head.split("\n")) {
            const m = /^@@(\w+) ?(.*)$/.exec(line.trim());
            if (m) meta[m[1]] = m[2].trim();
        }

        const nowMs = Number(meta.now) > 0 ? Number(meta.now) * 1000 : Date.now();
        const [zone = "+0000", zoneName = "UTC"] = (meta.tz || "").split(" ");
        const offset = offsetMinutes(zone);
        const mtime = Number(meta.mtime) || 0;

        return res.json({
            log,
            read_at: new Date().toISOString(),
            server_time: new Date(nowMs).toISOString(),
            timezone: { name: zoneName, offset: zone, minutes: offset },
            last_output_at: mtime ? new Date(mtime * 1000).toISOString() : null,
            size: Number(meta.size) || 0,
            cron: meta.cron || "unknown",
            schedule: {
                expression: job.schedule,
                text: describe(job.schedule),
                reboot: job.schedule === "@reboot",
                next: nextRuns(job.schedule, nowMs, offset, 6).map((ms) => new Date(ms).toISOString()),
            },
        });
    }));

    router.delete("/api/servers/:id/cron-jobs/:cid", write(async (req, res) => {
        const server = await ownedServer(req, res);
        if (!server) return;
        const job = await ownedJob(req, res, server);
        if (!job) return;

        const t = targetFor(server);
        const r = await sshExec(t, asRoot(t.user, removeScript(job.id)), 60_000);
        if (r.code !== 0) {
            res.status(502);
            return res.json({ error: r.stderr.trim() || "Could not remove the cron job from the server." });
        }

        await ServerCronJob.delete(job.id);
        res.status(204);
        return res.end();
    }));
}