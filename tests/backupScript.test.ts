import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import {
    FILE_NAME, backupScript, dirOf, envOf, installScript, matchOldNames, oldNamesScript, packDatabases, scriptOf, unpackDatabases,
    type BackupDb,
} from "../app/services/BackupScript.js";

const my = (name: string): BackupDb => ({ engine: "mysql", name });
const pg = (name: string): BackupDb => ({ engine: "postgres", name });
const CREDS = { app_key: "appkey123", app_secret: "appsecret123", refresh_token: "refresh123", folder: "/tylix-backups/s-1" };

/**
 * Runs the real script (bash, flock, gzip, dd, curl) with its folders moved to a
 * temp dir. mysqldump and pg_dump are stand-ins: "big" dumps 3.5 MB that doesn't
 * compress, "broken" fails half way. runuser runs the command as it is.
 */
async function run(databases: BackupDb[], opts: { keep?: number; dropbox?: string; before?: (dir: string) => void } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flux-backup-"));
    const bin = path.join(root, "bin");
    const dir = path.join(root, "files");
    fs.mkdirSync(bin);
    fs.mkdirSync(dir);
    const stub = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    const dump = (engine: string) => `
for last; do :; done
cat >/dev/null   # a dump that reads its input must not eat the list of databases
echo "${engine} dump of $last"
if [ "$last" = big ]; then head -c 3670016 /dev/urandom; fi
if [ "$last" = broken ]; then echo "cannot connect" >&2; exit 1; fi`;
    stub("mysqldump", dump("mysql"));
    stub("pg_dump", dump("postgres"));
    stub("runuser", '[ "$1 $2 $3" = "-u postgres --" ] || exit 9\nshift 3\nexec "$@"');
    fs.writeFileSync(path.join(root, "env"), "DROPBOX_APP_KEY='k'\nDROPBOX_APP_SECRET='s'\nDROPBOX_REFRESH_TOKEN='r'\n");
    opts.before?.(dir);

    let script = backupScript(1, { databases, retention: opts.keep ?? 3, schedule: "@daily" }, opts.dropbox ? CREDS : null)
        .replaceAll(dirOf(1), dir)
        .replaceAll(envOf(1), path.join(root, "env"))
        .replaceAll("/var/lock/", root + "/");
    if (opts.dropbox) {
        script = script
            .replaceAll("https://api.dropboxapi.com", opts.dropbox)
            .replaceAll("https://content.dropboxapi.com", opts.dropbox)
            .replace("PART_MB=64", "PART_MB=1")
            .replace("RETRY_WAIT=5", "RETRY_WAIT=0");
    }
    const file = path.join(root, "script");
    fs.writeFileSync(file, script);
    const result = await new Promise<{ code: number; out: string }>((resolve) => {
        const child = execFile("bash", [file], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }, (err, stdout, stderr) =>
            resolve({ code: err ? Number(err.code) : 0, out: stdout + stderr }));
        child.stdin?.end();
    });
    const files = fs.readdirSync(dir).sort();
    const read = (name: string) => fs.readFileSync(path.join(dir, name));
    return { ...result, files, read, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

/** Enough of Dropbox's API to check that uploaded files arrive whole. */
async function dropbox(opts: { expireAfter?: number; failOnce?: string[]; loseAnswer?: boolean; existing?: string[] } = {}) {
    const files = new Map<string, Buffer>();
    const calls: string[] = [];
    const deleted: string[] = [];
    const sessions = new Map<string, Buffer>();
    const failOnce = new Set(opts.failOnce ?? []);
    let token = 1;
    let used = 0;
    let lose = opts.loseAnswer ?? false;

    const server = http.createServer((req, res) => {
        const parts: Buffer[] = [];
        req.on("data", (c) => parts.push(c));
        req.on("end", () => {
            const body = Buffer.concat(parts);
            const url = req.url ?? "";
            const answer = (code: number, data: unknown) => { res.statusCode = code; res.end(JSON.stringify(data)); };
            if (url === "/oauth2/token") return answer(200, { access_token: `t${token}`, token_type: "bearer" });
            if (url === "/2/files/list_folder") return answer(200, { entries: (opts.existing ?? []).map((name) => ({ ".tag": "file", name })) });
            if (url === "/2/files/delete_v2") { deleted.push(JSON.parse(body.toString()).path); return answer(200, {}); }

            const what = url.replace("/2/files/", "");
            calls.push(what);
            if (opts.expireAfter !== undefined && used++ === opts.expireAfter) token++;
            if (req.headers.authorization !== `Bearer t${token}`) return answer(401, { error_summary: "expired_access_token/" });
            if (failOnce.delete(what)) return answer(503, {});

            const arg = JSON.parse(String(req.headers["dropbox-api-arg"]));
            if (what === "upload") { files.set(arg.path, body); return answer(200, {}); }
            if (what === "upload_session/start") { sessions.set("S1", body); return answer(200, { session_id: "S1" }); }
            const sofar = sessions.get(arg.cursor.session_id)!;
            if (arg.cursor.offset !== sofar.length) return answer(409, { error: { ".tag": "incorrect_offset", correct_offset: sofar.length } });
            const now = Buffer.concat([sofar, body]);
            sessions.set(arg.cursor.session_id, now);
            if (what === "upload_session/finish") { files.set(arg.commit.path, now); return answer(200, {}); }
            if (lose) { lose = false; return answer(500, {}); } // stored, but the client doesn't hear it
            return answer(200, {});
        });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    return { url, files, calls, deleted, close: () => server.close() };
}

test("each database is dumped with its own engine's tool, also when two share a name", async () => {
    const r = await run([my("shop"), pg("shop"), pg("blog")]);
    try {
        assert.equal(r.code, 0, r.out);
        assert.equal(r.files.length, 3);
        assert.ok(r.files.every((f) => FILE_NAME.test(f)), r.files.join());
        const text = (prefix: string) => gunzipSync(r.read(r.files.find((f) => f.startsWith(prefix))!)).toString();
        assert.equal(text("shop-"), "mysql dump of shop\n");
        assert.equal(text("shop.pg-"), "postgres dump of shop\n");
        assert.equal(text("blog.pg-"), "postgres dump of blog\n");
    } finally {
        r.cleanup();
    }
});

test("a database that fails is reported, leaves no half file, and the others still run", async () => {
    const r = await run([pg("broken"), my("shop")]);
    try {
        assert.equal(r.code, 1);
        assert.match(r.out, /broken \(postgres\): FAILED to dump/);
        assert.deepEqual(r.files.map((f) => f.split("-")[0]), ["shop"]);
    } finally {
        r.cleanup();
    }
});

test("retention keeps the newest files of one database and never touches a similar name", async () => {
    const old = ["shop.pg-20260101-000000.sql.gz", "shop.pg-20260102-000000.sql.gz", "shop-20260101-000000.sql.gz", "shop_pg-20260101-000000.sql.gz"];
    const box = await dropbox({ existing: old });
    const r = await run([pg("shop")], { keep: 1, dropbox: box.url, before: (dir) => old.forEach((f) => fs.writeFileSync(path.join(dir, f), "")) });
    try {
        assert.equal(r.code, 0, r.out);
        assert.equal(r.files.filter((f) => f.startsWith("shop.pg-")).length, 1);
        assert.ok(r.files.includes(old[2]) && r.files.includes(old[3]));
        assert.deepEqual(box.deleted, ["/tylix-backups/s-1/" + old[0]]);
    } finally {
        r.cleanup();
        box.close();
    }
});

for (const [name, opts] of Object.entries({
    "in parts": {},
    "when the token expires half way": { expireAfter: 2 },
    "when Dropbox fails once": { failOnce: ["upload_session/start", "upload_session/append_v2", "upload_session/finish"] },
    "when the answer to a part is lost": { loseAnswer: true },
})) {
    test(`a file over the request limit reaches Dropbox whole ${name}`, async () => {
        const box = await dropbox(opts);
        const r = await run([my("big")], { dropbox: box.url });
        try {
            assert.equal(r.code, 0, r.out);
            const sent = box.files.get(`/tylix-backups/s-1/${r.files[0]}`);
            assert.ok(sent, "nothing arrived");
            const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
            assert.equal(hash(sent), hash(r.read(r.files[0])));
            assert.ok(box.calls.includes("upload_session/append_v2"));
        } finally {
            r.cleanup();
            box.close();
        }
    });
}

test("a small file goes up in one request", async () => {
    const box = await dropbox();
    const r = await run([my("shop")], { dropbox: box.url });
    try {
        assert.equal(r.code, 0, r.out);
        assert.deepEqual(box.calls, ["upload"]);
    } finally {
        r.cleanup();
        box.close();
    }
});

test("installing asks only for the dump tools it needs", () => {
    const cfg = (databases: BackupDb[]) => ({ databases, retention: 7, schedule: "@daily" });
    const need = (t: string, s: string) => s.includes(`command -v ${t} `);
    const onlyPg = installScript(1, cfg([pg("a")]), null);
    assert.ok(need("pg_dump", onlyPg) && !need("mysqldump", onlyPg));
    const onlyMy = installScript(1, cfg([my("a")]), null);
    assert.ok(!need("pg_dump", onlyMy) && need("mysqldump", onlyMy));
    assert.throws(() => backupScript(1, cfg([my("a; rm -rf /")]), null));
});

test("the saved list keeps engines; rows from before it are recognised and matched by name", async () => {
    const list = [my("shop"), pg("shop")];
    assert.deepEqual(unpackDatabases(packDatabases(list)), list);
    for (const old of [null, undefined, "", "[]", '["shop"]', "{"]) assert.equal(unpackDatabases(old), null);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flux-backup-"));
    try {
        const file = path.join(root, "old");
        fs.writeFileSync(file, '#!/bin/bash\nlog "Backup started."\nfor DB in blog shop gone; do\n  FILE=x\ndone\n');
        const names = await new Promise<string>((resolve, reject) =>
            execFile("sh", ["-c", oldNamesScript(1).replace(scriptOf(1), file)], (e, out) => (e ? reject(e) : resolve(out))));
        const onServer = [{ name: "blog", engine: "postgres" }, { name: "shop", engine: "mysql" }, { name: "shop", engine: "postgres" }, { name: "other", engine: "mysql" }];
        assert.deepEqual(matchOldNames(names, onServer), [pg("blog"), my("shop"), pg("shop")]);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
