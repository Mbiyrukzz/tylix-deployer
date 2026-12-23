/**
 * Backup before deploy: off until a team admin turns it on for a site.
 *
 * It is a row in server_backups like any other, but with no schedule and with
 * deploy_site_id set, so its files show up on the server's Backups page and are
 * restored there. It is separate from the scheduled backups on purpose: a site
 * that is deployed ten times a day would otherwise push out a week of nightly
 * backups (each backup keeps its newest `retention` files).
 *
 * The files stay on the server: they are for going back after a bad deploy, and
 * a deploy shouldn't wait for an upload. Scheduled backups cover the rest.
 *
 * SiteDeployer runs it as the first phase of a deployment. If it fails, the
 * deployment fails before anything was changed.
 */

import { ServerBackup } from "../models/ServerBackup.js";
import { deployRunScript, runProblems } from "./BackupScript.js";
import { installBackup, type BackupServer, type SavedBackup } from "./BackupInstall.js";
import { shellScript } from "./Shell.js";
import type { SshResult } from "./Ssh.js";

export type DeployBackupRow = SavedBackup & { deploy_site_id: number; [key: string]: unknown };

export const DEFAULT_KEEP = 5;

/** The site's backup before deploys, or null when it is off. */
export async function deployBackupOf(siteId: number, serverId: number): Promise<DeployBackupRow | null> {
    const rows = (await ServerBackup.where("server_id", serverId).get()) as unknown as DeployBackupRow[];
    return rows.find((b) => Number(b.deploy_site_id) === Number(siteId)) ?? null;
}

interface Runner {
    exec(script: string, what: string): Promise<SshResult>;
    fail(result: SshResult): never;
    say(line: string): void;
}

/** Makes the backup, or fails the deployment. The output goes to the deployment's log and the backup's own. */
export async function runBeforeDeploy(backup: DeployBackupRow, server: BackupServer, api: Runner, install = installBackup): Promise<void> {
    const stop = (why: string, result: SshResult): never =>
        api.fail({ ...result, stderr: `The backup before the deploy failed, so nothing was deployed. ${why}`.trim() });

    // Written again each time: the site or the server may have changed since it was turned on.
    const problem = await install(backup, server);
    if (problem) stop(problem, { code: 1, stdout: "", stderr: "" } as SshResult);

    const result = await api.exec(shellScript({}, deployRunScript(Number(backup.id))), "Backing up before the deploy");
    if (result.code !== 0) stop(runProblems(result.stdout) || result.stderr.trim().split("\n").pop() || "", result);

    api.say("To go back to this moment: the server's Backups page, Restore.");
}
