/**
 * Backups per server: MySQL and PostgreSQL databases (same as DatabaseManager)
 * and site files, with an offsite copy in Dropbox or S3-compatible storage.
 * Team-scoped: a server on another team answers 404. Any member can list
 * backups and storage connections; everything else (creating and deleting
 * backups, running them, logs, downloading files, managing storage
 * connections) needs the admin role. Writes answer 402 while the team is
 * view only (withBillingLock).
 *
 * The schedule lives ON the server, not in the deployer, so backups keep
 * running when the deployer is down or restarting:
 *
 *   /usr/local/bin/tylix-backup-<id>      the backup script (root, 700)
 *   /etc/cron.d/tylix-backup-<id>         the schedule
 *   /etc/tylix/backup-<id>.env            Dropbox or S3 credentials (root, 600), only when used
 *   /var/backups/tylix/backup-<id>/       <db>-YYYYMMDD-HHMMSS.sql.gz (<db>.pg-... for PostgreSQL),
 *                                         <domain>-YYYYMMDD-HHMMSS.tar.gz (site files),
 *                                         newest N kept of each
 *   /var/log/tylix-backup-<id>.log        output of every run
 *
 * Each run dumps every selected database to its own file and archives every
 * selected site's files, keeps the newest `retention` files of each, and (when
 * a storage connection is chosen) uploads each file and prunes the storage to
 * the same retention. The script itself is in services/BackupScript.ts.
 *
 * Backups made before Dec 2026 ran a MySQL-only script, and their databases
 * were never saved on the row. "Run now" updates them first (upgradeOld).
 *
 *   GET    /api/backup-storages                        any member
 *   POST   /api/backup-storages                        admin: connect Dropbox ({ name, app_key, app_secret,
 *                                                      refresh_token }) or S3 ({ name, provider: "s3", s3_provider,
 *                                                      endpoint, region, bucket, folder, access_key, secret_key });
 *                                                      both are checked with the provider first
 *   DELETE /api/backup-storages/:sid                   admin
 *   GET    /api/servers/:id/backups                    any member
 *   POST   /api/servers/:id/backups                    admin: { name, schedule, retention, storage_id,
 *                                                      database_ids, site_ids }
 *   DELETE /api/servers/:id/backups/:bid               admin: removes the schedule; files stay on the server
 *   POST   /api/servers/:id/backups/:bid/run           admin: starts a run in the background
 *   GET    /api/servers/:id/backups/:bid/log           admin
 *   GET    /api/servers/:id/backups/:bid/files         admin
 *   GET    /api/servers/:id/backups/:bid/files/download?name=   admin
 *   DELETE /api/servers/:id/backups/:bid/files?name=   admin
 *   GET    /api/servers/:id/restores                   admin: the latest restore of each backup, and its progress
 *   POST   /api/servers/:id/backups/:bid/restore       admin: { name, confirm: <database or domain>, copy?, code? } puts a
 *                                                      database or a site's files back, in the background (services/BackupRestore.ts).
 *                                                      With two-factor on it needs a code.
 */

import type { Router } from "@tylix/core";
import { Server } from "../models/Server.js";
import { ServerDatabase } from "../models/ServerDatabase.js";
import { ServerBackup } from "../models/ServerBackup.js";
import { Deployment } from "../models/Deployment.js";
import { Site } from "../models/Site.js";
import { BackupStorage } from "../models/BackupStorage.js";
import { CryptoService } from "../services/CryptoService.js";
import { sshExec, type SshTarget } from "../services/Ssh.js";
import { requireTeam, requireRole, teamIdOfRow } from "../services/TeamScope.js";
import { withBillingLock } from "../services/BillingLock.js";
import { engineOf } from "../services/DatabaseEnv.js";
import {
    SAFE_NAME,
    dirOf,
    isBackupFile,
    logOf,
    matchOldNames,
    oldNamesScript,
    packDatabases,
    packSites,
    removeScript,
    runScript,
    unpackDatabases,
    unpackSites,
    type BackupDb,
} from "../services/BackupScript.js";
import { installBackup, offsiteFor, sitesFor, type BackupServer } from "../services/BackupInstall.js";
import { PROVIDER_NAMES, S3_SECRET, checkS3, describeTarget, readTarget, s3Target } from "../services/S3.js";
import { parseRestores, readRestorable, refuseDuringRestore, restoreDirOf, restoreReportScript, startRestoreScript } from "../services/BackupRestore.js";
import { sharedPathsOf } from "../services/ZeroDowntime.js";
import { describe } from "../services/CronSchedule.js";
import { audit, createGuard, requireStepUp } from "../services/RouteGuard.js";

type Handler = Parameters<Router["post"]>[1];
type Req = Parameters<Handler>[0];
type Res = Parameters<Handler>[1];

interface ServerRow {
    id: number; user_id: number; team_id: number | null; name: string; host: string; port: number; ssh_user: string; ssh_key: string;
    [key: string]: unknown;
}
interface BackupRow {
    id: number; user_id: number; server_id: number; name: string; db_names: string | null; site_ids?: string | null;
    storage_id: number; schedule: string; deploy_site_id?: number | null; retention: number; created_at: string;
    [key: string]: unknown;
}
interface StorageRow {
    id: number; user_id: number; team_id: number | null; name: string; provider: string; app_key: string;
    app_secret: string; refresh_token: string; settings?: string | null; created_at: string;
    [key: string]: unknown;
}
interface DbRow {
    id: number; user_id: number; server_id: number; name: string; engine?: string;
    [key: string]: unknown;
}

type SiteRow = Parameters<typeof sharedPathsOf>[0] & { id: number; team_id: number | null; domain: string; isolated_user: string; status: string };

const SAFE_SECRET = /^[A-Za-z0-9_-]{8,256}$/;
const PRESETS = ["@hourly", "@daily", "@weekly", "@monthly", "@yearly"];
const FIELD = /^[0-9*\/,\-]+$/;
const FIELD_MAX = [59, 23, 31, 12, 7];
const MAX_DOWNLOAD = 50 * 1024 * 1024;

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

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

/** Everything here lives under /etc and /var, so scripts run as root (via sudo when we aren't). */
function asRoot(connectUser: string, script: string): string {
    return `${connectUser === "root" ? "" : "sudo -n "}sh -c ${sq(script)}`;
}

function qs(req: Req, key: string): string {
    const q = (req as unknown as { query?: Record<string, unknown> }).query ?? {};
    return typeof q[key] === "string" ? (q[key] as string) : "";
}

/** Loads a server and answers 404 itself if it is missing or not on the caller's team. */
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

/** A backup belongs to the team of its server, so checking the server is enough. */
async function ownedBackup(req: Req, res: Res, server: ServerRow): Promise<BackupRow | null> {
    const b = (await ServerBackup.find(req.params.bid)) as BackupRow | null;
    if (!b || b.server_id !== server.id) {
        res.status(404);
        res.json({ error: "Backup not found." });
        return null;
    }
    return b;
}

/** Storage rows are team-scoped; teamIdOfRow also covers rows created before team_id existed. */
async function storageOnTeam(s: StorageRow | null, teamId: number): Promise<boolean> {
    return Boolean(s) && (await teamIdOfRow(s as StorageRow)) === teamId;
}

/** Returns the cleaned schedule, or null when it isn't a valid 5-field schedule or @preset. */
function checkSchedule(raw: string): string | null {
    if (PRESETS.includes(raw)) return raw;

    const parts = raw.split(/\s+/);
    if (parts.length !== 5) return null;

    for (let i = 0; i < 5; i++) {
        const part = parts[i];
        if (!FIELD.test(part)) return null;
        if (/\/0+(,|$)/.test(part)) return null;
        for (const n of part.match(/\d+/g) ?? []) {
            if (Number(n) > FIELD_MAX[i]) return null;
        }
    }
    return parts.join(" ");
}

const dbText = (list: BackupDb[] | null) =>
    (list ?? []).map((d) => (d.engine === "postgres" ? `${d.name} (PostgreSQL)` : d.name)).join(", ");

/**
 * Gives a backup made before PostgreSQL support the current script, and saves
 * which databases it covers. Returns an error message, or "" when it's done.
 */
async function upgradeOld(backup: BackupRow, server: ServerRow, t: SshTarget): Promise<string> {
    const found = await sshExec(t, asRoot(t.user, oldNamesScript(backup.id)), 30_000);
    if (found.code !== 0) return found.stderr.trim() || "Could not read the backup script on the server.";

    const onServer = (await ServerDatabase.where("server_id", server.id).get()) as unknown as DbRow[];
    const databases = matchOldNames(found.stdout, onServer);
    if (databases.length === 0) return "Couldn't tell which databases this backup covers. Delete it and create it again; its files stay on the server.";

    const problem = await installBackup(backup, server as unknown as BackupServer, databases);
    if (problem) return problem;

    await ServerBackup.update(backup.id, { db_names: packDatabases(databases) });
    return "";
}

function listScript(id: number): string {
    return [
        `cd ${dirOf(id)} 2>/dev/null || exit 0`,
        "for f in *.sql.gz *.tar.gz; do",
        '  [ -e "$f" ] || continue',
        `  printf '%s\\t%s\\t%s\\n' "$f" "$(stat -c %s "$f")" "$(stat -c %Y "$f")"`,
        "done",
    ].join("\n");
}

function downloadScript(id: number, name: string): string {
    return [
        `f=${dirOf(id)}/${name}`,
        '[ -f "$f" ] || { echo "That backup file no longer exists." >&2; exit 3; }',
        's=$(stat -c %s "$f")',
        `[ "$s" -le ${MAX_DOWNLOAD} ] || { echo too_large >&2; exit 7; }`,
        'base64 -w0 "$f"',
    ].join("\n");
}

// ---- Dropbox check (runs in the deployer, never on the server) ---------------

// Copying a token on a phone or out of a JSON reply often brings spaces, line
// breaks, quotes or the "refresh_token": label along. Dropbox credentials never
// contain any of those, so strip them instead of rejecting the paste.
function cleanDropboxValue(v: unknown): string {
    if (typeof v !== "string") return "";
    let out = v;
    const inJson = /"(?:refresh_token|code)"\s*:\s*"([^"]+)"/.exec(out);
    if (inJson) out = inJson[1];
    out = out.replace(/\s+/g, "");
    out = out.replace(/^['"`]+|['"`,;]+$/g, "");
    return out;
}

// Says which field is wrong, and why, rather than one message for all three.
function dropboxFieldProblem(key: string, secret: string, refresh: string): string | null {
    if (!SAFE_SECRET.test(key)) {
        return "The app key doesn't look right. Copy it again from the app's Settings tab on dropbox.com/developers/apps.";
    }
    if (!SAFE_SECRET.test(secret)) {
        return "The app secret doesn't look right. Click \"Show\" next to it on the app's Settings tab and copy it again (make sure your browser didn't fill in a saved password).";
    }
    if (/^sl\./i.test(refresh)) {
        return "That's a short-lived access token (it starts with \"sl.\") and stops working after a few hours. Use \"Get an access code\" below and paste that code instead.";
    }
    if (!SAFE_SECRET.test(refresh)) {
        return "The refresh token or access code doesn't look right. It only has letters, numbers, - and _. Copy it again.";
    }
    return null;
}

// Checks the credentials with Dropbox and returns the refresh token to keep.
// The last field takes either a refresh token or a one-time access code from
// https://www.dropbox.com/oauth2/authorize?...&token_access_type=offline (the
// code is swapped for a refresh token here, so nobody has to run curl).
async function checkDropbox(
    key: string,
    secret: string,
    refreshOrCode: string,
): Promise<{ error: string } | { refresh: string }> {
    try {
        const basic = Buffer.from(`${key}:${secret}`).toString("base64");
        const tokenCall = (params: Record<string, string>) =>
            fetch("https://api.dropboxapi.com/oauth2/token", {
                method: "POST",
                headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded" },
                body: new URLSearchParams(params).toString(),
            });
        // Dropbox answers some errors as JSON and some as plain text.
        const badClient = async (r: Response) => /invalid_client|client_id|client_secret/i.test(await r.text().catch(() => ""));

        let refresh = refreshOrCode;
        let tokenRes = await tokenCall({ grant_type: "refresh_token", refresh_token: refresh });

        if (!tokenRes.ok) {
            if (await badClient(tokenRes)) {
                return { error: "Dropbox rejected the app key or app secret. Check both on the app's Settings tab." };
            }

            // Not a refresh token: try it as a one-time access code.
            const codeRes = await tokenCall({ grant_type: "authorization_code", code: refreshOrCode });
            if (!codeRes.ok) {
                return {
                    error: "Dropbox didn't accept the refresh token or access code. Access codes work once and expire after a few minutes: get a fresh one and paste it straight away.",
                };
            }
            const exchanged = (await codeRes.json()) as { refresh_token?: string };
            if (!exchanged.refresh_token || !SAFE_SECRET.test(exchanged.refresh_token)) {
                return { error: "Dropbox gave an access code without offline access. Use the \"Get an access code\" link here (it asks for offline access) and try again." };
            }
            refresh = exchanged.refresh_token;
            tokenRes = await tokenCall({ grant_type: "refresh_token", refresh_token: refresh });
            if (!tokenRes.ok) return { error: "Dropbox swapped the access code but then refused the refresh token. Try again." };
        }

        const token = ((await tokenRes.json()) as { access_token?: string }).access_token;
        if (!token) return { error: "Dropbox didn't return an access token." };

        const listRes = await fetch("https://api.dropboxapi.com/2/files/list_folder", {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify({ path: "", limit: 1 }),
        });
        if (!listRes.ok) {
            return {
                error: "Dropbox accepted the login, but the app is missing permissions. Enable files.content.write and files.metadata.read on the Permissions tab, click Submit, then get a new access code.",
            };
        }
        return { refresh };
    } catch {
        return { error: "Couldn't reach Dropbox. Try again in a moment." };
    }
}

const publicStorage = (s: StorageRow) => {
    const target = s.provider === "s3" ? readTarget(s.settings) : null;
    return {
        id: s.id,
        name: s.name,
        provider: s.provider,
        // What it is, for the lists: "Dropbox", "Cloudflare R2"...
        kind: target ? PROVIDER_NAMES[target.provider] : "Dropbox",
        // Where files go: "Cloudflare R2: my-bucket/tylix-backups".
        where: target ? describeTarget(target) : "Dropbox: /tylix-backups",
        app_key: s.provider === "s3" ? "" : s.app_key,
        created_at: s.created_at,
    };
};

/** An S3 connection from the form: checked with the storage itself before anything is saved. */
async function s3Storage(body: Record<string, unknown>): Promise<{ error: string; field: string } | { settings: string; key: string; secret: string }> {
    const parsed = s3Target({ provider: body.s3_provider, endpoint: body.endpoint, region: body.region, bucket: body.bucket, folder: body.folder });
    if ("error" in parsed) return parsed;
    const clean = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, "") : "");
    const key = clean(body.access_key);
    const secret = clean(body.secret_key);
    if (!S3_SECRET.test(key)) return { error: "The access key ID doesn't look right. Copy it again.", field: "access_key" };
    if (!S3_SECRET.test(secret)) return { error: "The secret access key doesn't look right. Copy it again.", field: "secret_key" };
    const checked = await checkS3(parsed.target, key, secret);
    if ("error" in checked) return { error: checked.error, field: "" };
    return { settings: JSON.stringify(checked.target), key, secret };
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

    const restoreGuard = createGuard({ max: 10, windowMs: 15 * 60_000, what: "restores" });

    // ---- storages (Dropbox connections, shared by the team) -----------------
    router.get("/api/backup-storages", auth(async (req, res) => {
        const teamId = requireTeam(req as any, res as any);
        if (!teamId) return;

        const all = (await BackupStorage.all()) as StorageRow[];
        const own: StorageRow[] = [];
        for (const s of all) {
            if (await storageOnTeam(s, teamId)) own.push(s);
        }
        own.sort((a, b) => a.id - b.id);

        return res.json(own.map(publicStorage));
    }));

    router.post("/api/backup-storages", write(async (req, res) => {
        const teamId = requireTeam(req as any, res as any);
        if (!teamId) return;

        const body = (req.body ?? {}) as Record<string, unknown>;
        const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
        const name = str(body.name);
        const key = cleanDropboxValue(body.app_key);
        const secret = cleanDropboxValue(body.app_secret);
        const given = cleanDropboxValue(body.refresh_token);

        if (!name || name.length > 100) {
            res.status(422);
            return res.json({ error: "Give the connection a name (100 characters or fewer).", errors: { name: ["Give the connection a name."] } });
        }

        if (body.provider === "s3") {
            const made = await s3Storage(body);
            if ("error" in made) {
                res.status(422);
                return res.json({ error: made.error, ...(made.field ? { errors: { [made.field]: [made.error] } } : {}) });
            }
            const row = (await BackupStorage.create({
                user_id: req.user?.userId,
                team_id: teamId,
                name,
                provider: "s3",
                app_key: made.key,
                app_secret: CryptoService.encrypt(made.secret),
                refresh_token: "",
                settings: made.settings,
            })) as StorageRow | null;
            if (!row) {
                res.status(500);
                return res.json({ error: "Could not save the connection." });
            }
            res.status(201);
            return res.json(publicStorage(row));
        }
        const fieldProblem = dropboxFieldProblem(key, secret, given);
        if (fieldProblem) {
            res.status(422);
            return res.json({ error: fieldProblem });
        }

        const checked = await checkDropbox(key, secret, given);
        if ("error" in checked) {
            res.status(422);
            return res.json({ error: checked.error });
        }
        const refresh = checked.refresh;

        const row = (await BackupStorage.create({
            user_id: req.user?.userId,
            team_id: teamId,
            name,
            provider: "dropbox",
            app_key: key,
            app_secret: CryptoService.encrypt(secret),
            refresh_token: CryptoService.encrypt(refresh),
        })) as StorageRow | null;

        if (!row) {
            res.status(500);
            return res.json({ error: "Could not save the connection." });
        }

        res.status(201);
        return res.json(publicStorage(row));
    }));

    router.delete("/api/backup-storages/:sid", write(async (req, res) => {
        const teamId = requireTeam(req as any, res as any);
        if (!teamId) return;

        const s = (await BackupStorage.find(req.params.sid)) as StorageRow | null;
        if (!s || !(await storageOnTeam(s, teamId))) {
            res.status(404);
            return res.json({ error: "Connection not found." });
        }

        const used = ((await ServerBackup.all()) as BackupRow[]).some((b) => Number(b.storage_id) === s.id);
        if (used) {
            res.status(409);
            return res.json({ error: "A backup still uses this connection. Delete that backup first." });
        }

        await BackupStorage.delete(s.id);
        res.status(204);
        return res.end();
    }));

    // ---- backups -------------------------------------------------------------
    router.get("/api/servers/:id/backups", auth(async (req, res) => {
        const server = await ownedServer(req, res);
        if (!server) return;

        const storages = new Map(
            ((await BackupStorage.all()) as StorageRow[]).map((s) => [s.id, publicStorage(s)] as const),
        );
        const rows = ((await ServerBackup.all()) as BackupRow[])
            .filter((b) => b.server_id === server.id)
            .sort((a, b) => a.id - b.id);
        const deploySite = (b: BackupRow) => Number(b.deploy_site_id) || 0;
        const allSites = await sitesFor([...new Set(rows.flatMap((b) => [...unpackSites(b.site_ids), deploySite(b)]).filter(Boolean))], server.id);

        return res.json(
            rows.map((b) => {
                const sites = allSites.filter((x) => unpackSites(b.site_ids).includes(x.id));
                const storage = storages.get(Number(b.storage_id));
                return {
                id: b.id,
                name: b.name,
                databases: (unpackDatabases(b.db_names) ?? []).map((d) => d.name),
                db_text: dbText(unpackDatabases(b.db_names)),
                sites: sites.map((x) => ({ id: x.id, domain: x.domain })),
                sites_text: sites.map((x) => x.domain).join(", "),
                // Still on the MySQL-only script: "Run now" updates it.
                outdated: unpackDatabases(b.db_names) === null,
                storage_id: Number(b.storage_id),
                storage_name: Number(b.storage_id) > 0 ? (storage ? `${storage.kind}: ${storage.name}` : "A deleted connection") : "This server",
                schedule: b.schedule,
                schedule_text: deploySite(b)
                    ? `Before every deploy of ${allSites.find((x) => x.id === deploySite(b))?.domain ?? "a deleted site"}`
                    : describe(b.schedule),
                // Made on the site's page (site-deploy-backup.ts); 0 for scheduled backups.
                deploy_site_id: deploySite(b),
                retention: Number(b.retention),
                created_at: b.created_at,
                };
            }),
        );
    }));

    router.post("/api/servers/:id/backups", write(async (req, res) => {
        const server = await ownedServer(req, res);
        if (!server) return;

        const body = (req.body ?? {}) as Record<string, unknown>;
        const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
        const name = str(body.name);
        const schedule = checkSchedule(str(body.schedule).replace(/\s+/g, " "));
        const retention = Number(body.retention === undefined || body.retention === "" ? 7 : body.retention);
        const storageId = Number(body.storage_id) || 0;
        const ids = Array.isArray(body.database_ids) ? body.database_ids.map(Number) : [];
        const siteIds = Array.isArray(body.site_ids) ? [...new Set(body.site_ids.map(Number))] : [];

        const fail = (error: string) => {
            res.status(422);
            return res.json({ error });
        };

        if (!name || name.length > 100 || [...name].some((c) => c.charCodeAt(0) < 32)) {
            return fail("Give the backup a name (100 characters or fewer).");
        }
        if (!schedule) {
            return fail("Schedule must be five fields such as 0 2 * * * (numbers, *, / , -) or one of @hourly, @daily, @weekly, @monthly, @yearly.");
        }
        if (!Number.isInteger(retention) || retention < 1 || retention > 60) {
            return fail("Keep between 1 and 60 backups of each database or site.");
        }
        if (ids.length === 0 && siteIds.length === 0) return fail("Select at least one database or site.");
        const sites = await sitesFor(siteIds, server.id);
        if (sites.length !== siteIds.length) return fail("One of the selected sites isn't on this server.");

        // Databases belong to the server, and the server belongs to the team.
        const owned = ((await ServerDatabase.all()) as DbRow[]).filter((d) => d.server_id === server.id);
        const chosen = owned.filter((d) => ids.includes(d.id));
        if (chosen.length !== new Set(ids).size || chosen.some((d) => !SAFE_NAME.test(d.name))) {
            return fail("One of the selected databases doesn't exist on this server.");
        }
        const databases: BackupDb[] = chosen
            .map((d) => ({ engine: engineOf(d.engine), name: d.name }))
            .sort((a, b) => a.name.localeCompare(b.name) || a.engine.localeCompare(b.engine));

        if (storageId > 0 && !(await offsiteFor(storageId, server as unknown as BackupServer))) return fail("Choose a storage connection.");

        const row = (await ServerBackup.create({
            user_id: req.user?.userId,
            server_id: server.id,
            name,
            db_names: packDatabases(databases),
            site_ids: packSites(sites.map((x) => x.id)),
            storage_id: storageId,
            schedule,
            retention,
        })) as BackupRow | null;

        if (!row) {
            res.status(500);
            return res.json({ error: "Could not save the backup." });
        }

        const problem = await installBackup(row, server as unknown as BackupServer, databases);
        if (problem) {
            await ServerBackup.delete(row.id);
            res.status(502);
            return res.json({ error: problem });
        }

        res.status(201);
        return res.json({
            id: row.id, name, databases: databases.map((d) => d.name), sites: sites.map((x) => x.domain), storage_id: storageId, schedule, retention,
        });
    }));

    router.delete("/api/servers/:id/backups/:bid", write(async (req, res) => {
        const server = await ownedServer(req, res);
        if (!server) return;
        const backup = await ownedBackup(req, res, server);
        if (!backup) return;

        const t = targetFor(server);
        const r = await sshExec(t, asRoot(t.user, [refuseDuringRestore(backup.id), removeScript(backup.id), `rm -rf ${restoreDirOf(backup.id)}`].join("\n")), 60_000);
        if (r.code !== 0) {
            res.status(r.code === 9 ? 409 : 502);
            return res.json({ error: r.stderr.trim() || "Could not remove the backup from the server." });
        }

        await ServerBackup.delete(backup.id);
        res.status(204);
        return res.end();
    }));

    router.post("/api/servers/:id/backups/:bid/run", write(async (req, res) => {
        const server = await ownedServer(req, res);
        if (!server) return;
        const backup = await ownedBackup(req, res, server);
        if (!backup) return;

        const t = targetFor(server);
        if (unpackDatabases(backup.db_names) === null) {
            const problem = await upgradeOld(backup, server, t);
            if (problem) {
                res.status(502);
                return res.json({ error: problem });
            }
        }

        const r = await sshExec(t, asRoot(t.user, runScript(backup.id)), 30_000);
        if (r.code !== 0) {
            res.status(502);
            return res.json({ error: r.stderr.trim() || "Could not start the backup." });
        }

        res.status(202);
        return res.json({ ok: true });
    }));

    router.get("/api/servers/:id/backups/:bid/log", write(async (req, res) => {
        const server = await ownedServer(req, res);
        if (!server) return;
        const backup = await ownedBackup(req, res, server);
        if (!backup) return;

        const t = targetFor(server);
        const r = await sshExec(t, asRoot(t.user, `tail -n 200 ${logOf(backup.id)} 2>&1 || true`));
        if (r.code !== 0) {
            res.status(502);
            return res.json({ error: r.stderr.trim() || "Could not read the log." });
        }
        return res.json({ log: r.stdout.trim() || "No output yet." });
    }));

    // ---- backup files ----------------------------------------------------------
    router.get("/api/servers/:id/backups/:bid/files", write(async (req, res) => {
        const server = await ownedServer(req, res);
        if (!server) return;
        const backup = await ownedBackup(req, res, server);
        if (!backup) return;

        const t = targetFor(server);
        const r = await sshExec(t, asRoot(t.user, listScript(backup.id)));
        if (r.code !== 0) {
            res.status(502);
            return res.json({ error: r.stderr.trim() || "Could not list the backup files." });
        }

        const files = r.stdout
            .split("\n")
            .map((line) => line.split("\t"))
            .filter((p) => p.length === 3 && isBackupFile(p[0]))
            .map((p) => {
                const file = readRestorable(p[0]);
                const isSite = file?.kind === "files";
                return {
                    name: p[0], size: Number(p[1]), mtime: Number(p[2]),
                    kind: file?.kind ?? "database",
                    site: isSite ? file.name : "",
                    database: file && !isSite ? file.name : "", engine: file?.engine ?? "mysql", is_copy: file?.isCopy ?? false,
                };
            })
            .sort((a, b) => b.mtime - a.mtime);

        return res.json(files);
    }));

    router.get("/api/servers/:id/backups/:bid/files/download", write(async (req, res) => {
        const server = await ownedServer(req, res);
        if (!server) return;
        const backup = await ownedBackup(req, res, server);
        if (!backup) return;

        const name = qs(req, "name");
        if (!isBackupFile(name)) {
            res.status(422);
            return res.json({ error: "Invalid file name." });
        }

        const t = targetFor(server);
        const r = await sshExec(t, asRoot(t.user, downloadScript(backup.id, name)), 300_000);

        if (r.code === 7) {
            res.status(413);
            return res.json({
                error: `That file is over ${MAX_DOWNLOAD / 1024 / 1024} MB, too big to download through Flux. Get it from the backup's storage connection, or copy it from ${dirOf(backup.id)}/ with scp.`,
            });
        }
        if (r.code !== 0) {
            res.status(502);
            return res.json({ error: r.stderr.trim() || "Could not read the backup file." });
        }

        // ASSUMPTION: the response exposes setHeader() and end(Buffer) like Node's ServerResponse.
        const raw = res as unknown as { setHeader: (k: string, v: string) => void; end: (b?: Buffer) => void };
        const data = Buffer.from(r.stdout.trim(), "base64");
        res.status(200);
        raw.setHeader("Content-Type", "application/gzip");
        // Sent as is: the browser must not unpack it.
        raw.setHeader("Content-Disposition", `attachment; filename="${name}"`);
        raw.setHeader("Content-Length", String(data.length));
        return raw.end(data);
    }));

    router.delete("/api/servers/:id/backups/:bid/files", write(async (req, res) => {
        const server = await ownedServer(req, res);
        if (!server) return;
        const backup = await ownedBackup(req, res, server);
        if (!backup) return;

        const name = qs(req, "name");
        if (!isBackupFile(name)) {
            res.status(422);
            return res.json({ error: "Invalid file name." });
        }

        const t = targetFor(server);
        const r = await sshExec(t, asRoot(t.user, `rm -f ${dirOf(backup.id)}/${name}`));
        if (r.code !== 0) {
            res.status(502);
            return res.json({ error: r.stderr.trim() || "Could not delete the file." });
        }

        res.status(204);
        return res.end();
    }));

    // ---- restoring -------------------------------------------------------------
    router.get("/api/servers/:id/restores", write(async (req, res) => {
        const server = await ownedServer(req, res);
        if (!server) return;

        const backups = (await ServerBackup.where("server_id", server.id).get()) as unknown as BackupRow[];
        if (backups.length === 0) return res.json([]);

        const t = targetFor(server);
        const r = await sshExec(t, asRoot(t.user, restoreReportScript(backups.map((b) => Number(b.id)))), 30_000);
        if (r.code !== 0) {
            res.status(502);
            return res.json({ error: r.stderr.trim() || "Could not read the restores on the server." });
        }
        return res.json(
            parseRestores(r.stdout).map((x) => ({
                backup_id: x.backupId, file: x.file, kind: x.kind, name: x.name, engine: x.engine, is_copy: x.isCopy,
                state: x.state, step: x.step, why: x.why, copy: x.copy, copy_failed: x.copyFailed,
                started_at: x.startedAt, ended_at: x.endedAt, log: x.log,
            })),
        );
    }));

    router.post("/api/servers/:id/backups/:bid/restore", write(async (req, res) => {
        const server = await ownedServer(req, res);
        if (!server) return;
        const backup = await ownedBackup(req, res, server);
        if (!backup) return;

        const body = (req.body ?? {}) as Record<string, unknown>;
        const name = typeof body.name === "string" ? body.name : "";
        const file = readRestorable(name);
        if (!file) {
            res.status(422);
            return res.json({ error: "Choose a backup file." });
        }

        const refuse = (error: string) => {
            res.status(409);
            return res.json({ error });
        };
        let site: SiteRow | undefined;
        if (file.kind === "files") {
            const sites = (await Site.where("server_id", server.id).get()) as unknown as SiteRow[];
            site = sites.find((x) => x.domain === file.name && x.status !== "deleting" && Number(x.team_id) === Number(server.team_id));
            if (!site) return refuse(`There is no site called ${file.name} on this server any more. Create it on the Sites page, then restore again.`);
            if (await Deployment.where("site_id", site.id).whereIn("status", ["queued", "deploying"]).exists()) {
                return refuse(`${file.name} is being deployed. Restore its files when that has finished.`);
            }
        } else {
            const databases = (await ServerDatabase.where("server_id", server.id).get()) as unknown as DbRow[];
            if (!databases.some((d) => d.name === file.name && engineOf(d.engine) === file.engine)) {
                return refuse(
                    `There is no ${file.engine === "postgres" ? "PostgreSQL" : "MySQL"} database called ${file.name} on this server any more. Create it on the Database page, then restore again.`,
                );
            }
        }
        if (body.confirm !== file.name) {
            res.status(422);
            return res.json({ error: `Type ${file.name} to confirm.`, errors: { confirm: [`Type ${file.name} to confirm.`] } });
        }
        if (!restoreGuard(req, res)) return;
        if (!(await requireStepUp(req, res, "restore this backup"))) return;

        // Backups saved without their databases (before Dec 2026) might cover it too.
        const siblings = ((await ServerBackup.where("server_id", server.id).get()) as unknown as BackupRow[]).filter((b) => {
            if (site) return unpackSites(b.site_ids).includes(Number(site.id));
            const covered = unpackDatabases(b.db_names);
            return covered === null || covered.some((d) => d.name === file.name && d.engine === file.engine);
        });

        const copy = body.copy !== false;
        const t = targetFor(server);
        const script = startRestoreScript({
            backupId: Number(backup.id), file: name, copy, lockIds: siblings.map((b) => Number(b.id)),
            site: site && { user: site.isolated_user, domain: site.domain, sharedPaths: sharedPathsOf(site) },
        });
        const r = await sshExec(t, asRoot(t.user, script), 60_000);
        if (r.code !== 0) {
            res.status(r.code === 9 ? 409 : r.code === 3 ? 404 : 502);
            return res.json({ error: r.stderr.trim() || "Could not start the restore." });
        }

        await audit({
            userId: Number(req.user!.userId),
            teamId: Number(server.team_id),
            serverId: server.id,
            event: "backup.restore",
            message: `Started restoring ${site ? "the files of" : "the database"} ${file.name} on ${server.name} from ${name}.`,
            meta: { backup_id: backup.id, ...(site ? { site_id: site.id } : { database: file.name, engine: file.engine }), copy_first: copy },
        });

        res.status(202);
        return res.json({ ok: true });
    }));
}
