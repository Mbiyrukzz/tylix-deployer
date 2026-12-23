/**
 * Backup before deploy, for one site (how it works: app/services/DeployBackup.ts).
 *
 * GET    /api/sites/:id/deploy-backup   any member: on or off, what it covers, what can be chosen
 * PUT    /api/sites/:id/deploy-backup   admin: turn on, or change: { database_ids, files, retention }
 * DELETE /api/sites/:id/deploy-backup   admin: turn off (files already made stay on the server)
 *
 * Team-scoped (another team's site answers 404). Turning on and changing are
 * refused while the team is view only; turning off never is.
 */

import type { Router } from "@tylix/core";
import { Server } from "../models/Server.js";
import { ServerBackup } from "../models/ServerBackup.js";
import { ServerDatabase } from "../models/ServerDatabase.js";
import { Site } from "../models/Site.js";
import { asRoot, installBackup, sitesFor, type BackupServer } from "../services/BackupInstall.js";
import { refuseDuringRestore, restoreDirOf } from "../services/BackupRestore.js";
import { SAFE_NAME, packDatabases, packSites, removeScript, unpackDatabases, unpackSites } from "../services/BackupScript.js";
import { CryptoService } from "../services/CryptoService.js";
import { engineLabel, engineOf } from "../services/DatabaseEnv.js";
import { DEFAULT_KEEP, deployBackupOf, type DeployBackupRow } from "../services/DeployBackup.js";
import { requireActive } from "../services/EntitlementService.js";
import { audit, createGuard } from "../services/RouteGuard.js";
import { serverTarget } from "../services/Shell.js";
import { sshExec } from "../services/Ssh.js";
import { databasesInEnv } from "../services/StagingCopy.js";
import { hasRole, requireRole, requireTeam } from "../services/TeamScope.js";

type Handler = Parameters<Router["post"]>[1];

interface SiteRow {
    id: number; team_id: number | null; server_id: number; domain: string; status: string; env_content: string | null;
}
interface DbRow {
    id: number; name: string; engine?: string;
}

const guard = createGuard({ max: 30, windowMs: 15 * 60_000, scope: "user", what: "backup changes" });

/** One change per site at a time, so two clicks can't make two backups. */
const busy = new Set<number>();

async function findOwned(req: any, res: any): Promise<SiteRow | null> {
    const teamId = requireTeam(req, res);
    if (!teamId) return null;
    const site = (await Site.find(req.params.id)) as SiteRow | null;
    if (!site || Number(site.team_id) !== teamId) {
        res.status(404);
        res.json({ error: "Site not found." });
        return null;
    }
    return site;
}

async function serverOf(site: SiteRow): Promise<BackupServer | null> {
    const server = (await Server.find(site.server_id)) as BackupServer | null;
    return server && Number(server.team_id) === Number(site.team_id) ? server : null;
}

const databasesOn = async (serverId: number) =>
    ((await ServerDatabase.where("server_id", serverId).get()) as unknown as DbRow[]).filter((d) => SAFE_NAME.test(d.name));

async function state(site: SiteRow, backup: DeployBackupRow | null) {
    const databases = await databasesOn(site.server_id);
    const saved = backup ? (unpackDatabases(backup.db_names) ?? []) : [];
    // Off: the databases the site's own settings name are suggested.
    const suggested = backup ? [] : databasesInEnv(site.env_content ? CryptoService.decrypt(site.env_content) : "", databases);
    return {
        enabled: Boolean(backup),
        backup_id: backup ? Number(backup.id) : 0,
        files: backup ? unpackSites(backup.site_ids).includes(Number(site.id)) : false,
        retention: backup ? Number(backup.retention) : DEFAULT_KEEP,
        databases: databases.map((d) => ({
            id: Number(d.id),
            name: d.name,
            engine: engineLabel(engineOf(d.engine)),
            chosen: backup ? saved.some((x) => x.name === d.name && x.engine === engineOf(d.engine)) : suggested.includes(d.id),
        })),
        // Chosen, but no longer on the server: every deploy will stop until it is changed.
        missing: saved.filter((x) => !databases.some((d) => d.name === x.name && engineOf(d.engine) === x.engine)).map((x) => x.name),
    };
}

export async function routes(router: Router, { auth }: { auth: (handler: Handler) => Handler }) {
    router.get(
        "/api/sites/:id/deploy-backup",
        auth(async (req, res) => {
            const site = await findOwned(req, res);
            if (!site) return;
            return res.json({ ...(await state(site, await deployBackupOf(site.id, site.server_id))), can_manage: hasRole(req as any, "admin") });
        }),
    );

    router.put(
        "/api/sites/:id/deploy-backup",
        auth(async (req, res) => {
            const site = await findOwned(req, res);
            if (!site) return;
            if (!requireRole(req as any, res as any, "admin")) return;
            if (!(await requireActive(res as any, Number(site.team_id)))) return;

            const fail = (status: number, error: string) => {
                res.status(status);
                return res.json({ error });
            };
            const body = (req.body ?? {}) as Record<string, unknown>;
            const ids = Array.isArray(body.database_ids) ? [...new Set(body.database_ids.map(Number))] : [];
            const files = body.files === true;
            const retention = Number(body.retention ?? DEFAULT_KEEP);

            if (!Number.isInteger(retention) || retention < 1 || retention > 60) return fail(422, "Keep between 1 and 60 backups.");
            if (ids.length === 0 && !files) return fail(422, "Choose at least one database, or the site's files.");
            const chosen = (await databasesOn(site.server_id)).filter((d) => ids.includes(Number(d.id)));
            if (chosen.length !== ids.length) return fail(422, "One of the selected databases doesn't exist on this server.");
            if (files && (await sitesFor([site.id], site.server_id)).length === 0) return fail(422, "This site's files can't be backed up.");
            const server = await serverOf(site);
            if (!server) return fail(409, "The site's server no longer exists.");
            if (!guard(req as any, res as any)) return;
            if (busy.has(site.id)) return fail(409, "This is already being changed. Try again in a moment.");

            busy.add(site.id);
            try {
                const values = {
                    db_names: packDatabases(chosen.map((d) => ({ engine: engineOf(d.engine), name: d.name })).sort((a, b) => a.name.localeCompare(b.name))),
                    site_ids: packSites(files ? [site.id] : []),
                    retention,
                };
                const old = await deployBackupOf(site.id, site.server_id);
                const row = old
                    ? { ...old, ...values }
                    : ((await ServerBackup.create({
                          user_id: Number(req.user?.userId),
                          server_id: site.server_id,
                          name: `Before deploys of ${site.domain}`.slice(0, 100),
                          storage_id: 0,
                          schedule: "",
                          deploy_site_id: site.id,
                          ...values,
                      })) as unknown as DeployBackupRow | null);
                if (!row) return fail(500, "Couldn't save the setting.");

                const problem = await installBackup(row, server).catch((e: Error) => e.message);
                if (problem) {
                    if (!old) await ServerBackup.delete(row.id);
                    return fail(502, problem);
                }
                if (old) await ServerBackup.update(old.id, values);

                await audit({
                    userId: Number(req.user?.userId),
                    teamId: Number(site.team_id),
                    serverId: site.server_id,
                    event: old ? "site.deploy_backup_changed" : "site.deploy_backup_enabled",
                    level: "success",
                    message: `Backup before deploys ${old ? "changed" : "turned on"} for ${site.domain}.`,
                    meta: { site_id: site.id, backup_id: row.id, databases: chosen.map((d) => d.name), files, retention },
                });
                return res.json({ ...(await state(site, row)), can_manage: true });
            } finally {
                busy.delete(site.id);
            }
        }),
    );

    router.delete(
        "/api/sites/:id/deploy-backup",
        auth(async (req, res) => {
            const site = await findOwned(req, res);
            if (!site) return;
            if (!requireRole(req as any, res as any, "admin")) return;
            if (!guard(req as any, res as any)) return;

            const backup = await deployBackupOf(site.id, site.server_id);
            const server = await serverOf(site);
            if (backup) {
                if (server) {
                    const t = serverTarget(server);
                    const script = [refuseDuringRestore(backup.id), removeScript(backup.id), `rm -rf ${restoreDirOf(backup.id)}`].join("\n");
                    const r = await sshExec(t, asRoot(t.user, script), 60_000);
                    if (r.code !== 0) {
                        res.status(r.code === 9 ? 409 : 502);
                        return res.json({ error: r.stderr.trim() || "Couldn't reach the server to turn it off." });
                    }
                }
                await ServerBackup.delete(backup.id);
                await audit({
                    userId: Number(req.user?.userId),
                    teamId: Number(site.team_id),
                    serverId: site.server_id,
                    event: "site.deploy_backup_disabled",
                    level: "info",
                    message: `Backup before deploys turned off for ${site.domain}.`,
                    meta: { site_id: site.id, backup_id: backup.id },
                });
            }
            return res.json({ ...(await state(site, null)), can_manage: true });
        }),
    );
}
