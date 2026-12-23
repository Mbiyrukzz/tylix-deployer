import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseRestores, readRestorable, restoreReportScript, restoreScript, startRestoreScript } from "../app/services/BackupRestore.js";
import { EXCLUDES, ROOT_DIR, isBackupFile } from "../app/services/BackupScript.js";

const DOMAIN = "shop.example.com";
const GOOD = `${DOMAIN}-20261219-020000.tar.gz`;
const site = { user: "shop", domain: DOMAIN, sharedPaths: ["storage", "public/uploads"] };

type Files = Record<string, string>;
const put = (dir: string, files: Files) => {
    for (const [name, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), text);
    }
};

/** Runs the real scripts (tar, git, flock) with /home, the backups and the locks in a temp dir. */
function server() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flux-files-"));
    const bin = path.join(root, "bin");
    const dir = path.join(root, "backups", "backup-1");
    const live = path.join(root, "home", "shop", DOMAIN);
    const tmp = path.join(root, "tmp");
    for (const d of [bin, dir, live, tmp]) fs.mkdirSync(d, { recursive: true });
    const stub = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    // Everything that touches the site must run as its user.
    stub("runuser", `[ "$1 $2 $3" = "-u shop --" ] || exit 9\nshift 3\nexec "$@"`);
    stub("chown", "exit 0");
    const local = (script: string) =>
        script.replaceAll(ROOT_DIR, path.join(root, "backups")).replaceAll("/var/lock/", root + "/").replaceAll("/home/", path.join(root, "home") + "/");
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp };
    const report = () => parseRestores(execFileSync("sh", ["-c", local(restoreReportScript([1]))], { env, encoding: "utf8" }))[0];
    return {
        root, dir, live, tmp, stub,
        shared: path.join(root, "home", "shop", ".flux", DOMAIN, "shared"),
        read: (name: string, base = live) => { try { return fs.readFileSync(path.join(base, name), "utf8"); } catch { return null; } },
        /** An archive the way a backup makes it. */
        archive(files: Files, name = GOOD) {
            const src = fs.mkdtempSync(path.join(root, "src-"));
            put(src, files);
            const excludes = [...EXCLUDES.top.map((p) => `--exclude=${p}`)];
            execFileSync("tar", ["-C", src, "-czf", path.join(dir, name), "--exclude-vcs", "--anchored", ...excludes, "."]);
        },
        git(...args: string[]) {
            execFileSync("git", ["-C", live, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "ignore" });
        },
        async restore(file = GOOD, copy = true) {
            const r = spawnSync("sh", ["-c", local(startRestoreScript({ backupId: 1, file, copy, lockIds: [1], site }))], { env, encoding: "utf8" });
            assert.equal(r.status, 0, r.stderr);
            let x = report();
            for (let i = 0; i < 400 && x.state === "running"; i++) {
                await new Promise((done) => setTimeout(done, 25));
                x = report();
            }
            spawnSync("flock", ["-w", "5", path.join(root, "tylix-restore-1.lock"), "true"]);
            assert.deepEqual(fs.readdirSync(path.join(root, "backups", "restore-1")), ["log"], "cleans up after itself");
            assert.deepEqual(fs.readdirSync(tmp), [], "no temporary files left");
            return x;
        },
        cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
    };
}

test("archive names: the site, and nothing that isn't an archive", () => {
    assert.deepEqual(readRestorable(GOOD), { kind: "files", name: DOMAIN, engine: "", isCopy: false });
    assert.deepEqual(readRestorable(`${DOMAIN}-20261219-020000.before-restore.tar.gz`), { kind: "files", name: DOMAIN, engine: "", isCopy: true });
    assert.equal(readRestorable("shop-20261219-020000.sql.gz")?.kind, "database");
    assert.ok(isBackupFile(`${DOMAIN}-20261219-020000.before-restore.tar.gz`));
    for (const bad of ["", `../${GOOD}`, `${GOOD}; reboot`, `${GOOD}\n`, "shop-20261219-020000.tar.gz"]) assert.equal(readRestorable(bad), null, bad);

    const job = { backupId: 1, file: GOOD, copy: true, lockIds: [] };
    assert.throws(() => restoreScript(job), /Unsafe site/);
    assert.throws(() => restoreScript({ ...job, site: { ...site, domain: "other.example.com" } }), /Unsafe site/);
    assert.throws(() => restoreScript({ ...job, site: { ...site, sharedPaths: ["../etc"] } }), /Unsafe shared path/);
    assert.throws(() => restoreScript({ ...job, site: { ...site, sharedPaths: ["a b"] } }), /Unsafe shared path/);
    assert.doesNotMatch(restoreScript({ ...job, site }), /__[A-Z_]+__/, "every marker is filled in");
});

test("a git site: uploads come back, and code, .env and build output stay; it can be undone", async () => {
    const s = server();
    try {
        put(s.live, { "index.php": "new code", "odd [1]*.php": "new code", ".gitignore": "/storage\n/.env\n/public/build\n" });
        s.git("init", "-q");
        s.git("add", ".");
        s.git("commit", "-qm", "x");
        put(s.live, { ".env": "new env", "storage/a.jpg": "new a", "storage/later.jpg": "later", "public/build/app.js": "new build" });
        s.archive({
            "index.php": "old code", "odd [1]*.php": "old code", ".env": "old env", "storage/a.jpg": "old a", "storage/gone é.jpg": "gone",
            "public/build/app.js": "old build",
        });
        fs.chmodSync(s.live, 0o750);

        const r = await s.restore();
        assert.equal(r.state, "ok", JSON.stringify(r));
        assert.equal(s.read("storage/a.jpg"), "old a");
        assert.equal(s.read("storage/gone é.jpg"), "gone");
        assert.equal(s.read("storage/later.jpg"), "later", "files added since stay");
        for (const [name, text] of [["index.php", "new code"], ["odd [1]*.php", "new code"], [".env", "new env"], ["public/build/app.js", "new build"]]) {
            assert.equal(s.read(name), text, name);
        }
        assert.equal(fs.statSync(s.live).mode & 0o777, 0o750, "the folder keeps its permissions");

        assert.ok(r.copy);
        assert.equal((await s.restore(r.copy)).state, "ok");
        assert.equal(s.read("storage/a.jpg"), "new a");
    } finally {
        s.cleanup();
    }
});

test("a zero-downtime site: only its shared paths, into the shared folder, also from an archive of the whole site", async () => {
    const s = server();
    try {
        fs.rmdirSync(s.live);
        const release = path.join(s.root, "release");
        put(release, { "index.php": "new code" });
        fs.symlinkSync(release, s.live);
        put(s.shared, { ".env": "new env", "storage/a.jpg": "new a" });
        const disk = path.join(s.root, "disk");
        put(disk, { "b.jpg": "new b" });
        fs.mkdirSync(path.join(s.shared, "public"));
        fs.symlinkSync(disk, path.join(s.shared, "public/uploads"));
        s.archive({ "index.php": "old code", ".env": "old env", "storage/a.jpg": "old a", "storage-other/x": "x", "public/uploads/b.jpg": "old b" });

        const r = await s.restore();
        assert.equal(r.state, "ok", JSON.stringify(r));
        assert.equal(s.read("storage/a.jpg", s.shared), "old a");
        assert.equal(s.read("b.jpg", disk), "old b");
        assert.ok(fs.lstatSync(path.join(s.shared, "public/uploads")).isSymbolicLink(), "a linked folder stays a link");
        assert.equal(s.read(".env", s.shared), "new env");
        assert.deepEqual(fs.readdirSync(s.shared).sort(), [".env", "public", "storage"]);
        assert.equal(s.read("index.php"), "new code");

        s.archive({ "index.php": "old code", ".env": "old env" });
        const none = await s.restore();
        assert.equal(none.state, "failed");
        assert.match(none.why, /nothing in this backup to put back/);
    } finally {
        s.cleanup();
    }
});

test("a site without git gets everything back, but keeps its settings files", async () => {
    const s = server();
    try {
        put(s.live, { "wp-config.php": "new config", "wp-content/plugins/x/vendor/a.php": "new" });
        s.archive({ "wp-config.php": "old config", "index.php": "code", ".env": "old env", "wp-content/plugins/x/vendor/a.php": "old" });
        assert.equal((await s.restore()).state, "ok");
        assert.equal(s.read("wp-config.php"), "new config");
        assert.equal(s.read(".env"), "old env", "it had none");
        assert.equal(s.read("index.php"), "code");
        assert.equal(s.read("wp-content/plugins/x/vendor/a.php"), "old");
    } finally {
        s.cleanup();
    }
});

test("the journal of the current SQLite database doesn't stay next to the restored one", async () => {
    const s = server();
    try {
        put(s.live, { "data/app.sqlite": "new", "data/app.sqlite-wal": "new wal", "data/other.sqlite-wal": "not in the backup" });
        s.archive({ "data/app.sqlite": "old" });
        const r = await s.restore();
        assert.deepEqual([r.state, s.read("data/app.sqlite"), s.read("data/app.sqlite-wal"), s.read("data/other.sqlite-wal")], ["ok", "old", null, "not in the backup"]);
        assert.equal((await s.restore(r.copy)).state, "ok");
        assert.deepEqual([s.read("data/app.sqlite"), s.read("data/app.sqlite-wal")], ["new", "new wal"]);
    } finally {
        s.cleanup();
    }
});

test("a damaged archive or a missing site changes nothing, and a failed restore goes back to the copy", async () => {
    const s = server();
    try {
        put(s.live, { "a.txt": "new a", "b.txt": "new b" });
        s.archive({ "a.txt": "old a", "b.txt": "old b" });
        const whole = fs.readFileSync(path.join(s.dir, GOOD));
        fs.writeFileSync(path.join(s.dir, GOOD), whole.subarray(0, whole.length - 30));
        const damaged = await s.restore();
        assert.deepEqual([damaged.state, damaged.step, s.read("a.txt")], ["failed", "check", "new a"]);
        assert.match(damaged.why, /damaged/);
        fs.writeFileSync(path.join(s.dir, GOOD), whole);

        // The first unpacking breaks off after a.txt, like a full disk.
        const once = path.join(s.root, "broke");
        s.stub("tar", `
case " $* " in *" -xpf "*)
  if [ ! -e "${once}" ]; then : > "${once}"; /usr/bin/env -S PATH=/usr/bin:/bin tar "$@" ./a.txt; echo "tar: no space" >&2; exit 2; fi ;;
esac
PATH=/usr/bin:/bin exec tar "$@"`);
        const undone = await s.restore();
        assert.deepEqual([undone.state, undone.step], ["undone", "undo"], JSON.stringify(undone));
        assert.deepEqual([s.read("a.txt"), s.read("b.txt")], ["new a", "new b"]);

        fs.rmSync(once);
        assert.equal((await s.restore(GOOD, false)).state, "broken");
        fs.rmSync(s.live, { recursive: true });
        assert.match((await s.restore()).why, /isn't on this server any more/);
    } finally {
        s.cleanup();
    }
});

test("the newest 2 copies stay, and a link in the site can't lead the restore out of it", async () => {
    const s = server();
    try {
        for (const day of ["01", "02", "03"]) s.archive({ "a.txt": day }, `${DOMAIN}-202612${day}-020000.before-restore.tar.gz`);
        s.archive({ "a.txt": "old", "up/file.txt": "old" });
        assert.equal((await s.restore()).state, "ok");
        assert.equal(fs.readdirSync(s.dir).filter((f) => f.includes("before-restore")).length, 2);
        assert.ok(fs.existsSync(path.join(s.dir, GOOD)));

        // A file that is a link now is replaced, not written through.
        const outside = path.join(s.root, "outside");
        fs.writeFileSync(outside, "mine");
        fs.rmSync(path.join(s.live, "a.txt"));
        fs.symlinkSync(outside, path.join(s.live, "a.txt"));
        assert.equal((await s.restore()).state, "ok");
        assert.deepEqual([fs.readFileSync(outside, "utf8"), s.read("a.txt")], ["mine", "old"]);
    } finally {
        s.cleanup();
    }
});
