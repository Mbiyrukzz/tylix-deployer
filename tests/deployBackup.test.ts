import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { backupScript, cronOf, deployRunScript, dirOf, installScript, runProblems } from "../app/services/BackupScript.js";
import { runBeforeDeploy, type DeployBackupRow } from "../app/services/DeployBackup.js";
import { zeroDowntimePlan } from "../app/services/SiteDeployer.js";
import { usesSlots } from "../app/services/ZeroDowntime.js";
import type { BackupServer } from "../app/services/BackupInstall.js";

const cfg = { databases: [{ engine: "mysql" as const, name: "shop" }], retention: 5, schedule: "" };
const row = { id: 3, deploy_site_id: 8 } as unknown as DeployBackupRow;

test("without a schedule there is no cron file, and cron isn't needed", () => {
    const off = installScript(3, cfg, null);
    assert.ok(!off.includes(`cat > ${cronOf(3)}`) && !off.includes("Cron is not installed"));
    const on = installScript(3, { ...cfg, schedule: "@daily" }, null);
    assert.ok(on.includes(`cat > ${cronOf(3)}`) && on.includes("Cron is not installed"));
});

test("before a deploy the backup waits for its turn instead of skipping, and never ends well without a backup", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flux-deploy-"));
    try {
        const bin = path.join(root, "bin");
        const dir = path.join(root, "files");
        fs.mkdirSync(bin);
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(bin, "mysqldump"), "#!/bin/bash\necho data\n", { mode: 0o755 });
        fs.writeFileSync(path.join(dir, "shop-20261201-020000.sql.gz.part"), "left behind");
        const file = path.join(root, "script");
        const write = (wait: string) =>
            fs.writeFileSync(file, backupScript(3, cfg, null).replaceAll(dirOf(3), dir).replaceAll("/var/lock/", root + "/").replace("flock -w 600", `flock -w ${wait}`));
        const run = (...args: string[]) => spawnSync("bash", [file, ...args], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" });
        const hold = async (seconds: string) => {
            const child = spawn("flock", [path.join(root, "tylix-backup-3.lock"), "sh", "-c", `echo held; exec sleep ${seconds}`]);
            await new Promise((done) => child.stdout.once("data", done));
            return new Promise((done) => child.once("exit", done));
        };

        write("0.2");
        let held = hold("1");
        await new Promise((d) => setTimeout(d, 200));
        const skipped = run();
        assert.deepEqual([skipped.status, /skipping/.test(skipped.stdout)], [0, true], "the schedule skips");
        const late = run("deploy");
        assert.equal(late.status, 9);
        assert.match(runProblems(late.stdout), /^FAILED: another backup or restore is still running/);
        assert.deepEqual(fs.readdirSync(dir), ["shop-20261201-020000.sql.gz.part"], "nothing touched without the lock");
        await held;

        write("10");
        held = hold("0.6");
        await new Promise((d) => setTimeout(d, 200));
        const waited = run("deploy");
        assert.equal(waited.status, 0, waited.stdout + waited.stderr);
        assert.match(waited.stdout, /Waiting for another backup/);
        const files = fs.readdirSync(dir);
        assert.equal(files.length, 1);
        assert.match(files[0], /^shop-\d{8}-\d{6}\.sql\.gz$/, "and what an earlier run left behind is gone");
        await held;
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("the exit code of the backup survives writing its log", () => {
    const script = (code: number) => deployRunScript(3).replace(/\$SUDO \S*tylix-backup-3 deploy/, `(echo hello; exit ${code})`).replace(/tee -a \S+/, "tee -a /dev/null");
    assert.equal(spawnSync("bash", ["-c", `set -eu\nSUDO=""\n${script(1)}`]).status, 1);
    const ok = spawnSync("bash", ["-c", `set -eu\nSUDO=""\n${script(0)}`], { encoding: "utf8" });
    assert.deepEqual([ok.status, ok.stdout], [0, "hello\n"]);
});

test("a failed backup stops the deployment and says why", async () => {
    const attempt = async (problem: string, code: number, stdout: string) => {
        const said: string[] = [];
        let ran = false;
        const api = {
            exec: async () => { ran = true; return { code, stdout, stderr: "" }; },
            fail: (r: { stderr: string }): never => { throw new Error(r.stderr); },
            say: (line: string) => void said.push(line),
        };
        const error = await runBeforeDeploy(row, {} as BackupServer, api, async () => problem).then(() => "", (e: Error) => e.message);
        return { error, ran, said };
    };
    const good = await attempt("", 0, "[2026-12-23 10:00:00] Backup finished.\n");
    assert.deepEqual([good.error, good.said.length], ["", 1]);

    const bad = await attempt("", 1, "[2026-12-23 10:00:00] shop (mysql): FAILED to dump\n[2026-12-23 10:00:00] Backup finished with errors.\n");
    assert.match(bad.error, /nothing was deployed\. shop \(mysql\): FAILED to dump$/);

    const notSet = await attempt("mysqldump is not installed.", 0, "");
    assert.deepEqual([notSet.ran, /mysqldump is not installed/.test(notSet.error)], [false, true]);
});

test("zero downtime: a deploy that fails before it chose a slot (its backup, fetching the code) leaves the live instance alone", async () => {
    const site = { id: 8, server_id: 1, domain: "app.example.com", isolated_user: "app", type: "nodejs", port: 3000, zero_downtime: 1, zd_active_slot: "blue" };
    assert.ok(usesSlots(site));
    const plan = zeroDowntimePlan({ site: site as never, source: null, plugins: [], deploymentId: 5, rollbackTo: "", self: false });
    const scripts: string[] = [];
    await plan.onFailure!({ exec: async (script: string) => { scripts.push(script); return { code: 0, stdout: "", stderr: "" }; } } as never);
    assert.equal(scripts.length, 1);
    assert.match(scripts[0], /^SLOT=''$/m);
});
