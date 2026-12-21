import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo, LookupFunction } from "node:net";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { SignatureV4 } from "@smithy/signature-v4";
import { ARCHIVE_NAME, EXCLUDES, backupScript, dirOf, envOf, installScript, isBackupFile, type BackupCfg, type S3Creds } from "../app/services/BackupScript.js";
import { EMPTY_SHA256, addressOf, checkS3, readTarget, s3Target, sha256Hex, signV4, type S3Target } from "../app/services/S3.js";

// ---- signing ----

test("the signer matches AWS's own example and the AWS SDK", async () => {
    // "Example: GET Object" in the S3 docs for Signature Version 4.
    const headers = signV4({
        method: "GET", host: "examplebucket.s3.amazonaws.com", path: "/test.txt", headers: { range: "bytes=0-9" },
        payloadHash: EMPTY_SHA256, accessKey: "AKIAIOSFODNN7EXAMPLE", secretKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        region: "us-east-1", amzDate: "20130524T000000Z",
    });
    assert.equal(
        headers.authorization,
        "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );

    class Sha256 {
        private h;
        constructor(secret?: Uint8Array | string) {
            this.h = secret ? createHmac("sha256", Buffer.from(secret as Uint8Array)) : createHash("sha256");
        }
        update(d: Uint8Array | string) {
            this.h.update(typeof d === "string" ? d : Buffer.from(d));
        }
        async digest() {
            return new Uint8Array(this.h.digest());
        }
    }
    const sdk = new SignatureV4({ service: "s3", region: "auto", credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "abc+/=xyz12" }, sha256: Sha256, uriEscapePath: false, applyChecksum: false });
    const body = "hello";
    const date = new Date("2026-12-21T10:20:30Z");
    const signed = await sdk.sign(
        {
            method: "GET", protocol: "https:", hostname: "acct.r2.cloudflarestorage.com", path: "/bucket/",
            query: { "list-type": "2", prefix: "tylix-backups/web-1/shop-" },
            headers: { host: "acct.r2.cloudflarestorage.com", "x-amz-content-sha256": sha256Hex(body) },
        },
        { signingDate: date },
    );
    const mine = signV4({
        method: "GET", host: "acct.r2.cloudflarestorage.com", path: "/bucket/", query: [["prefix", "tylix-backups/web-1/shop-"], ["list-type", "2"]],
        payloadHash: sha256Hex(body), accessKey: "AKIDEXAMPLE", secretKey: "abc+/=xyz12", region: "auto", amzDate: "20261221T102030Z",
    });
    assert.equal(mine.authorization.split("Signature=")[1], String(signed.headers.authorization).split("Signature=")[1]);
});

// ---- providers ----

test("each provider's endpoint, as people paste it", () => {
    const ok = (form: Record<string, string>) => {
        const r = s3Target({ bucket: "my-bucket", ...form, provider: form.provider });
        assert.ok("target" in r, JSON.stringify(r));
        return r.target;
    };
    assert.deepEqual(ok({ provider: "aws", region: "eu-west-2" }), {
        provider: "aws", host: "s3.eu-west-2.amazonaws.com", region: "eu-west-2", bucket: "my-bucket", pathStyle: false, folder: "tylix-backups",
    });
    assert.equal(ok({ provider: "aws", bucket: "my.bucket" }).pathStyle, true, "a dotted bucket doesn't match the certificate");
    const id = "0123456789abcdef0123456789abcdef";
    assert.equal(ok({ provider: "r2", endpoint: `https://${id}.r2.cloudflarestorage.com/my-bucket` }).host, `${id}.r2.cloudflarestorage.com`);
    assert.equal(ok({ provider: "r2", endpoint: id }).region, "auto");
    assert.equal(ok({ provider: "r2", endpoint: `${id}.eu.r2.cloudflarestorage.com` }).host, `${id}.eu.r2.cloudflarestorage.com`);
    assert.deepEqual([ok({ provider: "b2", endpoint: "s3.us-west-004.backblazeb2.com" }).region, ok({ provider: "b2", endpoint: "https://s3.us-west-004.backblazeb2.com" }).host], ["us-west-004", "s3.us-west-004.backblazeb2.com"]);
    assert.equal(ok({ provider: "spaces", endpoint: "https://my-space.fra1.digitaloceanspaces.com" }).host, "fra1.digitaloceanspaces.com");
    assert.equal(ok({ provider: "wasabi", endpoint: "s3.wasabisys.com" }).region, "us-east-1");
    assert.deepEqual(ok({ provider: "other", endpoint: "https://s3.example.com:9000/", folder: "/backups/flux/" }), {
        provider: "other", host: "s3.example.com:9000", region: "us-east-1", bucket: "my-bucket", pathStyle: true, folder: "backups/flux",
    });

    const bad = (form: Record<string, string>, field: string) => {
        const r = s3Target({ bucket: "my-bucket", ...form, provider: form.provider });
        assert.ok("error" in r && r.field === field, JSON.stringify(r));
    };
    bad({ provider: "other", endpoint: "10.0.0.5" }, "endpoint");
    bad({ provider: "other", endpoint: "localhost" }, "endpoint");
    bad({ provider: "r2", endpoint: "evil.com" }, "endpoint");
    bad({ provider: "aws", bucket: "My_Bucket" }, "bucket");
    bad({ provider: "other", endpoint: "s3.example.com", folder: "a/../b" }, "folder");
    bad({ provider: "other", endpoint: "s3.example.com", folder: "it's" }, "folder");
    bad({ provider: "dropbox" }, "provider");

    const saved = ok({ provider: "b2", endpoint: "s3.eu-central-003.backblazeb2.com" });
    assert.deepEqual(readTarget(JSON.stringify(saved)), saved);
    assert.equal(readTarget('{"provider":"other","host":"169.254.169.254","bucket":"x"}'), null, "a saved row is checked again");
    assert.deepEqual(addressOf(saved), { host: "s3.eu-central-003.backblazeb2.com", base: "/my-bucket" });
});

// ---- a fake S3 that checks every signature ----

const KEY = "AKIATESTKEY12345";
const SECRET = "s3cr3t+/=key_value-0123456789abcdef0123456789abcdefXYZ"; // longer than 64 bytes with AWS4 in front

/** Enough of S3 to check that uploads arrive whole, signed, and that retention works. */
async function fakeS3(opts: { failPart?: number; secret?: string; region?: string; moved?: string } = {}) {
    const objects = new Map<string, Buffer>();
    const uploads = new Map<string, Map<number, Buffer>>();
    const calls: string[] = [];
    let partFailures = opts.failPart ? 1 : 0;
    let nextUpload = 1;

    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            const body = Buffer.concat(chunks);
            const url = new URL(req.url!, "http://x");
            const query = [...url.searchParams.entries()] as [string, string][];
            const reply = (status: number, xml = "", headers: Record<string, string> = {}) => {
                res.writeHead(status, { "content-type": "application/xml", ...headers }).end(xml);
            };
            const date = String(req.headers["x-amz-date"] ?? "");
            const hash = String(req.headers["x-amz-content-sha256"] ?? "");
            const auth = String(req.headers.authorization ?? "");
            const region = /Credential=[^/]+\/\d{8}\/([^/]+)\//.exec(auth)?.[1] ?? "";
            const verify = (host: string) =>
                signV4({ method: req.method!, host, path: url.pathname, query, payloadHash: hash, accessKey: KEY, secretKey: opts.secret ?? SECRET, region, amzDate: date }).authorization === auth;
            const host = String(req.headers.host);
            if (!verify(host) && !verify(host.replace(/:\d+$/, ""))) return reply(403, "<Error><Code>SignatureDoesNotMatch</Code></Error>");
            if (hash !== sha256Hex(body)) return reply(400, "<Error><Code>XAmzContentSHA256Mismatch</Code></Error>");
            if (opts.region && region !== opts.region) {
                return reply(301, `<Error><Code>PermanentRedirect</Code><Region>${opts.region}</Region></Error>`, { "x-amz-bucket-region": opts.region });
            }

            const key = decodeURIComponent(url.pathname.replace(/^\/bucket\//, ""));
            const q = Object.fromEntries(query);
            calls.push(`${req.method} ${key}${url.search}`);
            if (req.method === "GET" && q["list-type"] === "2") {
                const keys = [...objects.keys()].filter((k) => k.startsWith(q.prefix ?? "")).sort();
                return reply(200, `<ListBucketResult>${keys.map((k) => `<Contents><Key>${k}</Key><Size>1</Size></Contents>`).join("")}</ListBucketResult>`);
            }
            if (req.method === "POST" && "uploads" in q) {
                const id = `up/${nextUpload++}+x=`; // characters that must be escaped in a query
                uploads.set(id, new Map());
                return reply(200, `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
            }
            if (req.method === "PUT" && q.partNumber) {
                if (partFailures > 0 && Number(q.partNumber) === opts.failPart) {
                    partFailures--;
                    return reply(503, "<Error><Code>SlowDown</Code></Error>");
                }
                uploads.get(q.uploadId)!.set(Number(q.partNumber), body);
                return reply(200, "", { etag: `"etag-${q.partNumber}"` });
            }
            if (req.method === "POST" && q.uploadId) {
                const parts = uploads.get(q.uploadId)!;
                const listed = [...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>"etag-(\d+)"<\/ETag>/g)].map((m) => Number(m[1]));
                assert.deepEqual(listed, [...parts.keys()].sort((a, b) => a - b), "every part is listed with its ETag");
                objects.set(key, Buffer.concat(listed.map((n) => parts.get(n)!)));
                uploads.delete(q.uploadId);
                return reply(200, "<CompleteMultipartUploadResult/>");
            }
            if (req.method === "DELETE" && q.uploadId) {
                uploads.delete(q.uploadId);
                return reply(204);
            }
            if (req.method === "PUT") {
                objects.set(key, body);
                return reply(200, "", { etag: '"x"' });
            }
            if (req.method === "DELETE") {
                objects.delete(key);
                return reply(204);
            }
            reply(400);
        });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    // A failed assertion skips close(): the server must not keep the tests running.
    server.unref();
    const port = (server.address() as AddressInfo).port;
    return { port, objects, uploads, calls, close: () => new Promise((r) => server.close(r)) };
}

/**
 * Runs the real script (bash, curl, sha256sum, tar) with its folders moved to a
 * temp dir and its S3 endpoint at a local fake. mysqldump is a stand-in: "big"
 * dumps 3.5 MB that doesn't compress.
 */
async function run(cfg: Partial<BackupCfg>, s3: { port: number }, opts: { before?: (root: string, dir: string) => void } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flux-s3-"));
    const bin = path.join(root, "bin");
    const dir = path.join(root, "files");
    fs.mkdirSync(bin);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(bin, "mysqldump"), '#!/bin/bash\nfor last; do :; done\necho "dump of $last"\nif [ "$last" = big ]; then head -c 3670016 /dev/urandom; fi\n', { mode: 0o755 });
    fs.writeFileSync(path.join(root, "env"), `S3_ACCESS_KEY='${KEY}'\nS3_SECRET_KEY='${SECRET}'\n`);
    opts.before?.(root, dir);

    const creds: S3Creds = { kind: "s3", host: `127.0.0.1:${s3.port}`, base: "/bucket", region: "auto", dir: "tylix-backups/web-1-9", access_key: KEY, secret_key: SECRET };
    const script = backupScript(1, { databases: [], retention: 2, schedule: "@daily", ...cfg }, creds)
        .replaceAll(dirOf(1), dir)
        .replaceAll(envOf(1), path.join(root, "env"))
        .replaceAll("/var/lock/", root + "/")
        .replaceAll("/home/$SUSER", root + "/home/$SUSER")
        .replace('S3_URL="https://$S3_HOST"', 'S3_URL="http://$S3_HOST"')
        .replace("PART_MB=64", "PART_MB=1")
        .replace("RETRY_WAIT=5", "RETRY_WAIT=0")
        .replaceAll("--max-time 900", "--max-time 10");
    const file = path.join(root, "script");
    fs.writeFileSync(file, script);
    const result = await new Promise<{ code: number; out: string }>((resolve) => {
        const child = execFile("bash", [file], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }, (err, stdout, stderr) =>
            resolve({ code: err ? Number(err.code) : 0, out: stdout + stderr }));
        child.stdin?.end();
    });
    return { ...result, root, dir, files: fs.readdirSync(dir).sort(), cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test("files go up signed: small ones in one request, big ones in parts, and a failed part is tried again", async () => {
    const s3 = await fakeS3({ failPart: 2 });
    const r = await run({ databases: [{ engine: "mysql", name: "shop" }, { engine: "mysql", name: "big" }] }, s3);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /shop \(mysql\): uploaded to S3/);
    assert.match(r.out, /big \(mysql\): uploaded to S3/);
    for (const name of r.files) {
        const sent = s3.objects.get(`tylix-backups/web-1-9/${name}`);
        assert.ok(sent && sent.equals(fs.readFileSync(path.join(r.dir, name))), `${name} arrived whole`);
    }
    assert.ok(s3.calls.some((c) => c.startsWith("POST tylix-backups/web-1-9/big-") && c.includes("?uploads")), "the big one went in parts");
    assert.equal(s3.calls.filter((c) => c.includes("partNumber=2")).length, 2, "part 2 was sent again after a 503");
    assert.match(s3.calls.find((c) => c.includes("partNumber=1"))!, /uploadId=up%2F1%2Bx%3D/, "the upload id is escaped");
    assert.equal(s3.uploads.size, 0);
    r.cleanup();
    await s3.close();
});

test("retention in S3 keeps the newest of each label and never a similar name", async () => {
    const s3 = await fakeS3();
    const keep = ["shop-20200101-000000.sql.gz", "shop-20200102-000000.sql.gz", "shop_old-20200101-000000.sql.gz", "shop.pg-20200101-000000.sql.gz", "notes.txt"];
    for (const k of keep) s3.objects.set(`tylix-backups/web-1-9/${k}`, Buffer.from("x"));
    const r = await run({ databases: [{ engine: "mysql", name: "shop" }] }, s3);
    assert.equal(r.code, 0, r.out);
    const left = [...s3.objects.keys()].map((k) => k.replace("tylix-backups/web-1-9/", "")).sort();
    for (const k of ["notes.txt", "shop.pg-20200101-000000.sql.gz", "shop_old-20200101-000000.sql.gz"]) assert.ok(left.includes(k), `${k} is left alone`);
    assert.ok(!left.includes("shop-20200101-000000.sql.gz"), "the oldest of shop goes");
    assert.ok(left.includes("shop-20200102-000000.sql.gz"), "2 are kept: the new one and the newest before it");
    assert.equal(left.filter((k) => /^shop-\d{8}-\d{6}\.sql\.gz$/.test(k)).length, 2, "the newest 2 of shop");
    r.cleanup();
    await s3.close();
});

test("a wrong secret is reported in the log, and the run fails", async () => {
    const s3 = await fakeS3({ secret: "another-secret-value" });
    const r = await run({ databases: [{ engine: "mysql", name: "shop" }] }, s3);
    assert.equal(r.code, 1);
    assert.match(r.out, /S3: upload failed: HTTP 403 SignatureDoesNotMatch/);
    assert.match(r.out, /Backup finished with errors\./);
    r.cleanup();
    await s3.close();
});

test("site files: what a deploy can't bring back, from the shared folder of a zero-downtime site", async () => {
    const s3 = await fakeS3();
    const r = await run(
        { sites: [{ user: "shop", domain: "shop.example.com" }, { user: "blog", domain: "blog.example.com" }, { user: "gone", domain: "gone.example.com" }] },
        s3,
        {
            before: (root) => {
                const put = (p: string, text = "x") => {
                    fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
                    fs.writeFileSync(path.join(root, p), text);
                };
                // A plain site: its folder, without what deploys rebuild.
                put("home/shop/shop.example.com/index.php", "<?php");
                put("home/shop/shop.example.com/wp-content/uploads/cat.jpg", "meow");
                put("home/shop/shop.example.com/wp-content/plugins/seo/vendor/lib.php", "plugin code");
                put("home/shop/shop.example.com/vendor/autoload.php");
                put("home/shop/shop.example.com/node_modules/x/index.js");
                put("home/shop/shop.example.com/.git/HEAD");
                put("home/shop/shop.example.com/storage/logs/app.log");
                // Zero-downtime: the site folder is a link to a release; only shared/ is archived.
                put("home/blog/.flux/blog.example.com/releases/1/app.js", "code");
                put("home/blog/.flux/blog.example.com/shared/storage/app/upload.pdf", "pdf");
                fs.symlinkSync(path.join(root, "home/blog/.flux/blog.example.com/releases/1"), path.join(root, "home/blog/blog.example.com"));
            },
        },
    );
    assert.equal(r.code, 1, "the missing site fails the run");
    assert.match(r.out, /gone\.example\.com \(files\): FAILED to archive: .*gone\.example\.com isn't there/);
    assert.match(r.out, /shop\.example\.com \(files\): uploaded to S3/);
    assert.match(r.out, /blog\.example\.com \(shared files\): uploaded to S3/);

    const list = (domain: string) => {
        const name = r.files.find((f) => f.startsWith(`${domain}-`))!;
        assert.ok(ARCHIVE_NAME.test(name) && isBackupFile(name));
        const tar = gunzipSync(fs.readFileSync(path.join(r.dir, name)));
        // File names in a tar header: 100 bytes at the start of each 512-byte block.
        const names: string[] = [];
        for (let at = 0; at + 512 <= tar.length; at += 512) {
            const n = tar.subarray(at, at + 100).toString("utf8").replace(/\0.*$/s, "");
            const magic = tar.subarray(at + 257, at + 262).toString();
            if (n && magic === "ustar") names.push(n);
        }
        return names.filter((n) => !n.endsWith("/")).sort();
    };
    assert.deepEqual(list("shop.example.com"), ["./index.php", "./wp-content/plugins/seo/vendor/lib.php", "./wp-content/uploads/cat.jpg"]);
    assert.deepEqual(list("blog.example.com"), ["./storage/app/upload.pdf"]);
    assert.ok(EXCLUDES.top.includes("./vendor"));
    r.cleanup();
    await s3.close();
});

test("installing writes the keys to a root-only file and checks for the tools it needs", () => {
    const creds: S3Creds = { kind: "s3", host: "s3.eu-west-2.amazonaws.com", base: "", region: "eu-west-2", dir: "tylix-backups/web-1-9", access_key: KEY, secret_key: SECRET };
    const out = installScript(4, { databases: [], sites: [{ user: "shop", domain: "shop.example.com" }], retention: 3, schedule: "@daily" }, creds);
    assert.match(out, new RegExp(`S3_SECRET_KEY='${SECRET.replace(/[+/=]/g, "\\$&")}'`));
    assert.match(out, /chmod 600 \/etc\/tylix\/backup-4\.env/);
    assert.match(out, /command -v tar /);
    assert.match(out, /command -v sha256sum /);
    assert.ok(!/(-macopt|--user|-u ).*S3_SECRET/.test(backupScript(4, { databases: [], retention: 1, schedule: "@daily" }, creds)), "the secret never goes on a command line");
    assert.throws(() => installScript(4, { databases: [], retention: 1, schedule: "@daily" }, { ...creds, secret_key: "x'; rm -rf /" }));
    assert.throws(() => installScript(4, { databases: [], sites: [{ user: "shop", domain: "a.com; reboot" }], retention: 1, schedule: "@daily" }, null));
    assert.match(installScript(4, { databases: [{ engine: "mysql", name: "shop" }], retention: 1, schedule: "@daily" }, null), /rm -f \/etc\/tylix\/backup-4\.env/);
});

// ---- checking a connection ----

const toLocal: LookupFunction = (_h, o, cb) => (o.all ? (cb as any)(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4));

test("a connection is checked by writing, listing and deleting a file; AWS's region is corrected", async () => {
    const s3 = await fakeS3();
    const target: S3Target = { provider: "other", host: `s3.test:${s3.port}`, region: "us-east-1", bucket: "bucket", pathStyle: true, folder: "tylix-backups" };
    const ok = await checkS3(target, KEY, SECRET, { insecureHttp: true, lookup: toLocal });
    assert.deepEqual(ok, { target });
    assert.equal(s3.objects.size, 0, "the test file is gone");
    assert.deepEqual(s3.calls.map((c) => c.split(" ")[0]), ["PUT", "GET", "DELETE"]);

    const wrong = await checkS3(target, KEY, "not-the-secret", { insecureHttp: true, lookup: toLocal });
    assert.match("error" in wrong ? wrong.error : "", /secret access key doesn't match/);
    await s3.close();

    const moved = await fakeS3({ region: "eu-west-2" });
    const aws: S3Target = { provider: "aws", host: "s3.us-east-1.amazonaws.com", region: "us-east-1", bucket: "bucket", pathStyle: true, folder: "tylix-backups" };
    const fixed = await checkS3(aws, KEY, SECRET, { insecureHttp: true, lookup: toLocal, port: moved.port });
    assert.deepEqual("target" in fixed && [fixed.target.region, fixed.target.host], ["eu-west-2", "s3.eu-west-2.amazonaws.com"]);
    await moved.close();

    const internal = await checkS3({ ...target, host: "s3.test" }, KEY, SECRET);
    assert.ok("error" in internal, "s3.test doesn't resolve to anything public");
});
