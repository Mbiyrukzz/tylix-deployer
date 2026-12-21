import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { parseRestores, readFileName, restoreReportScript, restoreScript, startRestoreScript } from "../app/services/BackupRestore.js";
import { FILE_NAME, ROOT_DIR } from "../app/services/BackupScript.js";

const GOOD = "shop-20261219-020000.sql.gz";

/**
 * Runs the real scripts with their folders moved to a temp dir. The "database" is
 * a file: mysqldump prints it, DROP empties it, and mysql writes its input to it.
 * Input with FAIL in it is refused, like a statement that doesn't run.
 */
function server(database = "old data\n") {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flux-restore-"));
    const bin = path.join(root, "bin");
    const dir = path.join(root, "backups", "backup-1");
    const db = path.join(root, "db");
    fs.mkdirSync(bin);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(db, database);
    const stub = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    stub("mysqldump", `[ -e "${root}/dump-fails" ] && exit 1\ncat "${db}"`);
    stub("mysql", `
case "$*" in
  *"SHOW CREATE"*) if [ -e "${db}" ]; then printf 'shop\\tCREATE DATABASE shop\\n'; else exit 1; fi ;;
  *datadir*) echo /tmp ;;
  *DATA_LENGTH*) echo 0 ;;
  *"COUNT("*) wc -l < "${db}" ;;
  *"DROP DATABASE"*) [ -e "${root}/locked" ] && exit 1; : > "${db}" ;;
  *"CREATE DATABASE"*) ;;
  *) cat > "${db}.in"; cat "${db}.in" > "${db}"; ! grep -q FAIL "${db}.in" ;;
esac`);
    const local = (script: string) => script.replaceAll(ROOT_DIR, path.join(root, "backups")).replaceAll("/var/lock/", root + "/");
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
    const report = () => parseRestores(execFileSync("sh", ["-c", local(restoreReportScript([1]))], { env, encoding: "utf8" }))[0];
    return {
        root, dir, report,
        db: () => fs.readFileSync(db, "utf8"),
        drop: () => fs.rmSync(db),
        file: (name: string, text: string | Buffer) => fs.writeFileSync(path.join(dir, name), typeof text === "string" ? gzipSync(text) : text),
        async restore(file: string, copy = true) {
            const r = spawnSync("sh", ["-c", local(startRestoreScript({ backupId: 1, file, copy, lockIds: [1, 2] }))], { env, encoding: "utf8" });
            if (r.status !== 0) return { code: r.status, message: r.stderr.trim(), report: null };
            let x = report();
            for (let i = 0; i < 200 && x.state === "running"; i++) {
                await new Promise((done) => setTimeout(done, 25));
                x = report();
            }
            // The process lets go of its lock just after its last line.
            spawnSync("flock", ["-w", "5", path.join(root, "tylix-restore-1.lock"), "true"]);
            return { code: 0, message: "", report: x };
        },
        cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
    };
}

test("file names: the database and engine, and nothing that isn't a backup", () => {
    assert.deepEqual(readFileName(GOOD), { name: "shop", engine: "mysql", isCopy: false });
    assert.deepEqual(readFileName("shop.pg-20261219-020000.before-restore.sql.gz"), { name: "shop", engine: "postgres", isCopy: true });
    for (const bad of ["", "../shop-20261219-020000.sql.gz", "shop-20261219-020000.sql.gz; rm -rf /", "Shop-20261219-020000.sql.gz", "shop.sql.gz", GOOD + "\n"]) {
        assert.equal(readFileName(bad), null, bad);
        assert.throws(() => restoreScript({ backupId: 1, file: bad, copy: true, lockIds: [] }), /Unsafe/);
    }
    assert.ok(FILE_NAME.test("shop-20261219-020000.before-restore.sql.gz"), "copies can be listed and downloaded");
});

test("a restore saves the current database first, and restoring that undoes it", async () => {
    const s = server();
    try {
        s.file(GOOD, "backup data\n");
        const { report: r } = await s.restore(GOOD);
        assert.equal(r?.state, "ok");
        assert.equal(s.db(), "backup data\n");
        assert.ok(r!.copy && r!.startedAt > 0 && r!.endedAt >= r!.startedAt);
        assert.equal(gunzipSync(fs.readFileSync(path.join(s.dir, r!.copy))).toString(), "old data\n");
        assert.deepEqual(fs.readdirSync(path.join(s.root, "backups", "restore-1")), ["log"], "cleans up after itself");

        assert.equal((await s.restore(r!.copy)).report?.state, "ok");
        assert.equal(s.db(), "old data\n");
    } finally {
        s.cleanup();
    }
});

test("a damaged file, a locked database or a failed copy changes nothing", async () => {
    const s = server();
    try {
        s.file(GOOD, gzipSync("backup data\n".repeat(500)).subarray(0, 40));
        let { report: r } = await s.restore(GOOD);
        assert.equal(r?.state, "failed");
        assert.match(r!.why, /damaged/);

        s.file(GOOD, "backup data\n");
        fs.writeFileSync(path.join(s.root, "locked"), "");
        ({ report: r } = await s.restore(GOOD));
        assert.equal(r?.state, "failed");
        assert.match(r!.why, /busy/);
        fs.rmSync(path.join(s.root, "locked"));

        fs.writeFileSync(path.join(s.root, "dump-fails"), "");
        ({ report: r } = await s.restore(GOOD));
        assert.deepEqual([r?.state, r?.copyFailed], ["failed", true]);
        assert.equal(s.db(), "old data\n");
        assert.equal((await s.restore(GOOD, false)).report?.state, "ok", "unless the copy is skipped on purpose");
        assert.equal(s.db(), "backup data\n");

        s.drop();
        assert.match((await s.restore(GOOD)).report!.why, /no database called shop/);
        assert.equal((await s.restore("shop-20200101-000000.sql.gz")).code, 3);
    } finally {
        s.cleanup();
    }
});

test("MySQL: when loading fails, the copy is put back", async () => {
    const s = server();
    try {
        s.file(GOOD, "half of it\nFAIL\n");
        const { report: r } = await s.restore(GOOD);
        assert.deepEqual([r?.state, r?.step], ["undone", "undo"]);
        assert.equal(s.db(), "old data\n");

        assert.equal((await s.restore(GOOD, false)).report?.state, "broken");
    } finally {
        s.cleanup();
    }
});

test("no restore while a backup of the database runs, and the newest 3 copies stay", async () => {
    const s = server();
    try {
        s.file(GOOD, "backup data\n");
        for (const day of ["01", "02", "03", "04"]) s.file(`shop-202612${day}-020000.before-restore.sql.gz`, day);
        s.file("shop_b-20261201-020000.before-restore.sql.gz", "another database");

        const lock = fs.openSync(path.join(s.root, "tylix-backup-2.lock"), "w");
        const holder = spawnSync("flock", ["-n", "3"], { stdio: ["ignore", "ignore", "ignore", lock] });
        assert.equal(holder.status, 0);
        const refused = await s.restore(GOOD);
        assert.equal(refused.code, 9);
        assert.match(refused.message, /running/);
        assert.equal(s.db(), "old data\n");
        fs.closeSync(lock);

        // Restoring the oldest copy: it is the one that would be cleaned up.
        assert.equal((await s.restore("shop-20261201-020000.before-restore.sql.gz")).report?.state, "ok");
        const copies = fs.readdirSync(s.dir).filter((f) => f.includes("before-restore")).sort();
        assert.equal(copies.length, 5);
        assert.ok(copies.includes("shop-20261201-020000.before-restore.sql.gz") && !copies.includes("shop-20261202-020000.before-restore.sql.gz"));
        assert.ok(copies.includes("shop_b-20261201-020000.before-restore.sql.gz"));
        assert.ok(fs.existsSync(path.join(s.dir, GOOD)));
    } finally {
        s.cleanup();
    }
});

test("PostgreSQL: a dump's own BEGIN and COMMIT go, and only those", () => {
    const script = restoreScript({ backupId: 1, file: "shop.pg-20261219-020000.sql.gz", copy: true, lockIds: [] });
    const filter = /one_transaction\(\) \{\n[\s\S]*?\n\}/.exec(script)![0];
    const dump = [
        "CREATE PROCEDURE p() AS $$", "BEGIN", "COMMIT;", "$$;",
        "COPY public.words (w) FROM stdin;", "BEGIN;", "-- Data for Name: BLOBS; Type: BLOBS;", "COMMIT;", "\\.",
        "-- Data for Name: BLOBS; Type: BLOBS; Schema: -; Owner: -", "", "BEGIN;", "SELECT pg_catalog.lo_open('1', 131072);", "COMMIT;",
        "COPY public.more (w) FROM stdin;", "COMMIT;", "\\.", "",
    ];
    const out = execFileSync("bash", ["-c", `${filter}\none_transaction`], { input: dump.join("\n"), encoding: "utf8" });
    assert.deepEqual(out.split("\n"), dump.filter((_, i) => i !== 11 && i !== 13));
});

test("a restore that ended without a word is reported by how far it got", () => {
    const at = (file: string, step: string) => parseRestores(`@backup 4 idle\n@restore ${file} 1797760800\n@step check\n@step ${step}\n`)[0];
    assert.equal(at(GOOD, "copy").state, "stopped");
    assert.match(at(GOOD, "copy").why, /before it changed anything/);
    assert.match(at(GOOD, "load").why, /probably incomplete/);
    assert.match(at("shop.pg-20261219-020000.sql.gz", "load").why, /as it was/);
    assert.equal(parseRestores(`@backup 4 running\n@restore ${GOOD} 1797760800\n@step load\n`)[0].state, "running");
    assert.deepEqual(parseRestores("@clock 1\n"), []);
});
