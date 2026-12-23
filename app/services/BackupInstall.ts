/**
 * Puts a backup's script on its server again, from what is saved about it:
 * when it is created, when an older one is updated, and when one of its sites
 * is deleted (SiteDestroyer). The script itself is in BackupScript.ts.
 */

import { BackupStorage } from "../models/BackupStorage.js";
import { ServerBackup } from "../models/ServerBackup.js";
import { Site } from "../models/Site.js";
import {
    SITE_DOMAIN, SITE_USER, installScript, packSites, removeScript, unpackDatabases, unpackSites, type BackupCfg, type BackupDb, type BackupSite, type Offsite,
} from "./BackupScript.js";
import { CryptoService } from "./CryptoService.js";
import { addressOf, readTarget } from "./S3.js";
import { serverTarget } from "./Shell.js";
import { sshExec } from "./Ssh.js";
import { teamIdOfRow } from "./TeamScope.js";

export interface BackupServer {
    id: number;
    user_id: number;
    team_id: number | null;
    name: string;
    host: string;
    port: number;
    ssh_user: string;
    ssh_key: string;
    ssh_host_key?: string | null;
}

export interface SavedBackup {
    id: number;
    server_id: number;
    db_names: string | null;
    site_ids?: string | null;
    storage_id: number;
    schedule: string;
    /** The site whose deploys this backup runs before (DeployBackup.ts). */
    deploy_site_id?: number | null;
    retention: number;
}

interface StorageRow {
    id: number;
    user_id: number;
    team_id: number | null;
    provider: string;
    app_key: string;
    app_secret: string;
    refresh_token: string;
    settings?: string | null;
}

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Everything here lives under /etc and /var, so scripts run as root (via sudo when we aren't). */
export function asRoot(connectUser: string, script: string): string {
    return `${connectUser === "root" ? "" : "sudo -n "}sh -c ${sq(script)}`;
}

/** "web-1" for a server called "Web 1", as part of a folder name. */
const slugOf = (server: BackupServer) => String(server.name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "server";

/** Where a server's offsite copies go, or null when the connection isn't the team's (or is broken). */
export async function offsiteFor(storageId: number, server: BackupServer): Promise<Offsite | null> {
    const s = (await BackupStorage.find(storageId)) as StorageRow | null;
    if (!s || (await teamIdOfRow(s)) !== Number(server.team_id)) return null;
    const folder = `${slugOf(server)}-${server.id}`;

    if (s.provider === "s3") {
        const target = readTarget(s.settings);
        if (!target) return null;
        const { host, base } = addressOf(target);
        return {
            kind: "s3",
            host,
            base,
            region: target.region,
            dir: `${target.folder}/${folder}`,
            access_key: s.app_key,
            secret_key: CryptoService.decrypt(s.app_secret),
        };
    }
    return {
        kind: "dropbox",
        app_key: s.app_key,
        app_secret: CryptoService.decrypt(s.app_secret),
        refresh_token: CryptoService.decrypt(s.refresh_token),
        folder: `/tylix-backups/${folder}`,
    };
}

/** The sites of this server among `ids`, as the script wants them. Others (deleted, or elsewhere) are left out. */
export async function sitesFor(ids: number[], serverId: number): Promise<(BackupSite & { id: number })[]> {
    if (ids.length === 0) return [];
    const rows = (await Site.query().select("id", "server_id", "domain", "isolated_user", "status").whereIn("id", ids).get()) as unknown as {
        id: number; server_id: number; domain: string; isolated_user: string; status: string;
    }[];
    return rows
        .filter((r) => Number(r.server_id) === serverId && SITE_DOMAIN.test(r.domain) && SITE_USER.test(r.isolated_user) && r.status !== "deleting")
        .map((r) => ({ id: Number(r.id), user: r.isolated_user, domain: r.domain }))
        .sort((a, b) => a.domain.localeCompare(b.domain));
}

/**
 * Writes the backup's script and schedule on the server. `databases` defaults
 * to the saved list. Returns what went wrong, or "".
 */
export async function installBackup(backup: SavedBackup, server: BackupServer, databases?: BackupDb[]): Promise<string> {
    let offsite: Offsite | null = null;
    if (Number(backup.storage_id) > 0) {
        offsite = await offsiteFor(Number(backup.storage_id), server);
        if (!offsite) return "This backup's storage connection no longer exists. Delete the backup and create it again.";
    }
    const cfg: BackupCfg = {
        databases: databases ?? unpackDatabases(backup.db_names) ?? [],
        sites: await sitesFor(unpackSites(backup.site_ids), Number(server.id)),
        retention: Number(backup.retention),
        schedule: backup.schedule,
    };
    const t = serverTarget(server);
    const r = await sshExec(t, asRoot(t.user, installScript(Number(backup.id), cfg, offsite)), 60_000);
    return r.code === 0 ? "" : r.stderr.trim() || "Could not set up the backup on the server.";
}

/**
 * A site is being deleted: the backups that covered its files stop trying
 * (they would fail every night). Its archives stay on the server, like a
 * deleted backup's files. The backup it made before its own deploys goes with
 * it. Without a server (a forced delete) only the saved
 * list changes. Returns what couldn't be updated, for the log.
 */
export async function dropSite(siteId: number, serverId: number, server: BackupServer | null): Promise<string[]> {
    const backups = (await ServerBackup.where("server_id", serverId).get()) as unknown as SavedBackup[];
    const problems: string[] = [];
    for (const b of backups) {
        if (Number(b.deploy_site_id) === siteId) {
            await ServerBackup.delete(b.id);
            if (!server) continue;
            const t = serverTarget(server);
            const r = await sshExec(t, asRoot(t.user, removeScript(Number(b.id))), 60_000);
            if (r.code !== 0) problems.push(`backup ${b.id}: ${r.stderr.trim()}`);
            continue;
        }
        const ids = unpackSites(b.site_ids);
        if (!ids.includes(siteId)) continue;
        const site_ids = packSites(ids.filter((x) => x !== siteId));
        await ServerBackup.update(b.id, { site_ids });
        if (!server) continue;
        const problem = await installBackup({ ...b, site_ids }, server);
        if (problem) problems.push(`backup ${b.id}: ${problem}`);
    }
    return problems;
}
