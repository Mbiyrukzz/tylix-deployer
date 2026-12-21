import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    copyDbName,
    copyDbUser,
    databasesInEnv,
    filesScript,
    htpasswdLine,
    mysqlCopyScript,
    nginxScript,
    nginxSnippet,
    pgCopyScript,
    readInfo,
    rewriteEnv,
    rewriteScript,
    suggestDomain,
    suggestUser,
    taskRunning,
    unsupportedReason,
} from "../app/services/StagingCopy.js";

const live = { type: "laravel", status: "ready", source_control_id: 3, repository: "acme/shop", staging_of: null, origin: "" };

test("which sites can be copied, and why not", () => {
    assert.equal(unsupportedReason(live), "");
    assert.match(unsupportedReason({ ...live, staging_of: 4 }), /already a staging copy/);
    assert.match(unsupportedReason({ ...live, status: "creating" }), /isn't ready/);
    assert.match(unsupportedReason({ ...live, type: "wordpress" }), /repository/);
    assert.match(unsupportedReason({ ...live, type: "docker" }), /Docker/);
    assert.match(unsupportedReason({ ...live, origin: "import" }), /Imported/);
    assert.match(unsupportedReason({ ...live, source_control_id: 0 }), /no repository/);
});

test("names: staging.<domain>, <user>_stg, <db>_staging and <user>_db, free and within the limits", () => {
    assert.equal(suggestDomain("www.shop.com"), "staging.shop.com");
    assert.equal(suggestUser("shop", []), "shop_stg");
    assert.equal(suggestUser("shop", ["shop_stg"]), "shop_stg2");
    assert.equal(suggestUser("a".repeat(32), []).length, 32);
    assert.equal(copyDbName("shop", [], "mysql"), "shop_staging");
    assert.equal(copyDbName("shop", ["shop_staging"], "mysql"), "shop_staging2");
    assert.ok(copyDbName("x".repeat(64), [], "postgres").length <= 63);
    assert.equal(copyDbUser("my-shop_stg", []), "my_shop_stg_db");
    assert.match(copyDbUser("u".repeat(32), []), /^[a-z][a-z0-9_]{0,31}$/);
});

const SWAP = {
    from: { name: "shop", user: "shop_user", password: "Live-Secret-Password-1234567890ab" },
    to: { name: "shop_staging", user: "shop_stg_db", password: "Copy-Secret-Password-0987654321zz" },
};

test("the environment points at the copy: names, users, passwords, URLs and connection strings", () => {
    const env = [
        "APP_NAME=Shop",
        "APP_URL=https://shop.com",
        "ASSET_URL=https://www.shop.com/assets",
        "DB_DATABASE=shop",
        "DB_USERNAME=shop_user",
        `DB_PASSWORD="${SWAP.from.password}"`,
        `DATABASE_URL=mysql://shop_user:${SWAP.from.password}@127.0.0.1:3306/shop?ssl=false`,
        `ConnectionStrings__DefaultConnection=Server=127.0.0.1;Database=shop;User=shop_user;Password=${SWAP.from.password}`,
        "SPRING_DATASOURCE_URL=jdbc:mysql://127.0.0.1:3306/shop",
        "SESSION_DOMAIN=.shop.com",
        "SANCTUM_STATEFUL_DOMAINS=shop.com,www.shop.com,localhost:3000",
        "MAIL_FROM_ADDRESS=hello@shop.com",
        "SHOP_TITLE=shop",
        "# DB_DATABASE=shop",
        "export STRIPE_KEY=sk_live_abc",
    ].join("\n");
    const { text, changes } = rewriteEnv(env, [SWAP], { domain: "shop.com" }, { domain: "staging.shop.com", user: "shop_stg", laravel: false });
    const v = (key: string) => text.split("\n").find((l) => l.startsWith(`${key}=`) || l.startsWith(`export ${key}=`))?.split("=").slice(1).join("=");

    assert.equal(v("APP_URL"), "https://staging.shop.com");
    assert.equal(v("ASSET_URL"), "https://staging.shop.com/assets");
    assert.equal(v("DB_DATABASE"), "shop_staging");
    assert.equal(v("DB_USERNAME"), "shop_stg_db");
    assert.equal(v("DB_PASSWORD"), `"${SWAP.to.password}"`);
    assert.equal(v("DATABASE_URL"), `mysql://shop_stg_db:${SWAP.to.password}@127.0.0.1:3306/shop_staging?ssl=false`);
    assert.equal(v("ConnectionStrings__DefaultConnection"), `Server=127.0.0.1;Database=shop_staging;User=shop_stg_db;Password=${SWAP.to.password}`);
    assert.equal(v("SPRING_DATASOURCE_URL"), "jdbc:mysql://127.0.0.1:3306/shop_staging");
    assert.equal(v("SESSION_DOMAIN"), ".staging.shop.com");
    assert.equal(v("SANCTUM_STATEFUL_DOMAINS"), "staging.shop.com,staging.shop.com,localhost:3000");
    // Left alone: an email address, a value that just happens to be the name, comments, other secrets.
    assert.equal(v("MAIL_FROM_ADDRESS"), "hello@shop.com");
    assert.equal(v("SHOP_TITLE"), "shop");
    assert.ok(text.includes("# DB_DATABASE=shop"));
    assert.ok(text.includes("export STRIPE_KEY=sk_live_abc"));
    assert.equal(text.includes(SWAP.from.password), false, "the live password is gone");
    assert.ok(changes.includes("DB_PASSWORD") && changes.includes("APP_URL"));
    assert.equal(changes.some((c) => c.includes(SWAP.to.password)), false, "changes name keys, never values");
});

test("Laravel copies stop sending email and get their own Redis and cache prefix", () => {
    const withRedis = rewriteEnv("APP_URL=https://shop.com\nREDIS_HOST=127.0.0.1\nMAIL_MAILER=smtp\nCACHE_PREFIX=shop_", [], { domain: "shop.com" }, { domain: "staging.shop.com", user: "shop_stg", laravel: true });
    assert.match(withRedis.text, /^MAIL_MAILER=log$/m);
    assert.match(withRedis.text, /^REDIS_PREFIX=shop_stg_$/m);
    assert.match(withRedis.text, /^CACHE_PREFIX=shop_stg_$/m);
    assert.equal((withRedis.text.match(/CACHE_PREFIX/g) ?? []).length, 1, "replaced, not added twice");

    const noRedis = rewriteEnv("APP_URL=https://shop.com", [], { domain: "shop.com" }, { domain: "staging.shop.com", user: "shop_stg", laravel: true });
    assert.doesNotMatch(noRedis.text, /REDIS_PREFIX/);
    const node = rewriteEnv("REDIS_URL=redis://127.0.0.1", [], { domain: "shop.com" }, { domain: "staging.shop.com", user: "shop_stg", laravel: false });
    assert.doesNotMatch(node.text, /MAIL_MAILER|REDIS_PREFIX/);
});

test("finding the databases a site uses", () => {
    const dbs = [{ id: 1, name: "shop" }, { id: 2, name: "blog" }, { id: 3, name: "analytics" }, { id: 4, name: "crm" }];
    const env = "DB_DATABASE=shop\nDATABASE_URL=postgresql://u:p@127.0.0.1:5432/blog\nX=Server=a;Database=crm;\nNOTE=analytics is separate";
    assert.deepEqual(databasesInEnv(env, dbs), [1, 2, 4]);
    assert.deepEqual(databasesInEnv("", dbs), []);
});

test("a custom deploy script moves to the copy's folder", () => {
    const script = "cd /home/shop/shop.com\nphp artisan migrate --force\ncp /home/shop/.flux/shop.com/shared/x /home/shop/backup";
    assert.equal(
        rewriteScript(script, { user: "shop", domain: "shop.com" }, { user: "shop_stg", domain: "staging.shop.com" }),
        "cd /home/shop_stg/staging.shop.com\nphp artisan migrate --force\ncp /home/shop_stg/.flux/staging.shop.com/shared/x /home/shop_stg/backup",
    );
    assert.equal(rewriteScript("", { user: "a", domain: "a.com" }, { user: "b", domain: "b.com" }), "");
});

test("the password line nginx reads is salted SHA-1, and checks out", () => {
    const salt = Buffer.from("0123456789abcdef", "hex");
    const line = htpasswdLine("staging", "hunter2hunter2", salt);
    const m = /^staging:\{SSHA\}(.+)\n$/.exec(line);
    assert.ok(m);
    const raw = Buffer.from(m[1], "base64");
    assert.deepEqual(raw.subarray(20), salt);
    assert.deepEqual(raw.subarray(0, 20), createHash("sha1").update("hunter2hunter2").update(salt).digest());
});

test("the nginx snippet: always noindex; the password lets Let's Encrypt through", () => {
    const open = nginxSnippet("staging.shop.com", false);
    assert.match(open, /X-Robots-Tag "noindex, nofollow" always/);
    assert.doesNotMatch(open, /auth_basic/);
    const closed = nginxSnippet("staging.shop.com", true);
    assert.match(closed, /auth_basic \$flux_staging_auth;/);
    assert.match(closed, /acme-challenge/);
    assert.match(closed, /set \$flux_staging_auth off;/);
    assert.match(closed, /tylix-plugins\/staging\.shop\.com\/\.staging-htpasswd/);
});

test("stored info: defaults, and a task left running too long no longer blocks", () => {
    const info = readInfo("{broken");
    assert.equal(info.protect, true);
    assert.equal(info.copy_files, true);
    assert.deepEqual(info.databases, []);
    const now = Date.now();
    assert.equal(taskRunning({ ...info, task: { kind: "refresh", state: "running", step: "files", started_at: now - 60_000, finished_at: 0, error: "" } }, now), true);
    assert.equal(taskRunning({ ...info, task: { kind: "refresh", state: "running", step: "files", started_at: now - 7 * 3600_000, finished_at: 0, error: "" } }, now), false);
});

test("scripts refuse unsafe names and are valid bash", () => {
    assert.throws(() => mysqlCopyScript("shop; rm -rf /", "x", "y"));
    assert.throws(() => pgCopyScript("shop", "x'y", "z"));
    assert.throws(() => filesScript({ fromUser: "../root", fromDomain: "a.com", toUser: "b", toDomain: "b.com", zeroDowntime: false }));
    assert.throws(() => nginxScript("bad domain", "", null));
    for (const script of [
        mysqlCopyScript("shop", "shop_staging", "shop_stg_db"),
        pgCopyScript("shop", "shop_staging", "shop_stg_db"),
        filesScript({ fromUser: "shop", fromDomain: "shop.com", toUser: "shop_stg", toDomain: "staging.shop.com", zeroDowntime: true }),
        nginxScript("staging.shop.com", nginxSnippet("staging.shop.com", true), "staging:{SSHA}abc\n"),
        nginxScript("staging.shop.com", nginxSnippet("staging.shop.com", false), null),
    ]) {
        const r = spawnSync("bash", ["-n"], { input: script });
        assert.equal(r.status, 0, String(r.stderr));
    }
    assert.match(mysqlCopyScript("shop", "shop_staging", "own"), /DEFINER=`own`@`localhost`/);
});

// The real file copy, run with bash in a temporary folder standing in for /home.
function runFiles(zeroDowntime: boolean, setup: (live: string, home: string) => void) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "flux-staging-"));
    const liveDir = path.join(home, "shop", "shop.com");
    fs.mkdirSync(liveDir, { recursive: true });
    fs.mkdirSync(path.join(home, "shop_stg", "staging.shop.com"), { recursive: true });
    setup(liveDir, home);
    const script = filesScript({ fromUser: "shop", fromDomain: "shop.com", toUser: "shop_stg", toDomain: "staging.shop.com", zeroDowntime })
        .split('"/home/').join(`"${home}/`)
        .replace(/chown -R [^\n]+/, "true");
    const r = spawnSync("bash", ["-c", script], { encoding: "utf8" });
    return { home, out: r.stdout + r.stderr, code: r.status, dst: path.join(home, "shop_stg", "staging.shop.com") };
}

const write = (file: string, text = "x") => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
};

test("files: a git checkout gives what git doesn't track, minus what a deploy rebuilds", () => {
    const r = runFiles(false, (dir) => {
        execFileSync("git", ["init", "-q", dir]);
        write(path.join(dir, "app.php"), "tracked");
        write(path.join(dir, ".gitignore"), "/public/uploads\n/node_modules\n/vendor\n.env\n/storage/logs\n");
        execFileSync("git", ["-C", dir, "add", "."]);
        execFileSync("git", ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
        write(path.join(dir, "public/uploads/cat.jpg"), "meow");
        write(path.join(dir, "storage/app/invoice.pdf"), "pdf");
        write(path.join(dir, "storage/logs/laravel.log"), "noise");
        write(path.join(dir, "node_modules/x/index.js"));
        write(path.join(dir, "vendor/autoload.php"));
        write(path.join(dir, ".env"), "DB_PASSWORD=live");
        write(path.join(dir, "app.php"), "changed but tracked");
    });
    assert.equal(r.code, 0, r.out);
    assert.equal(fs.readFileSync(path.join(r.dst, "public/uploads/cat.jpg"), "utf8"), "meow");
    assert.ok(fs.existsSync(path.join(r.dst, "storage/app/invoice.pdf")));
    for (const gone of ["storage/logs/laravel.log", "node_modules", "vendor", ".env", "app.php"]) {
        assert.equal(fs.existsSync(path.join(r.dst, gone)), false, `${gone} isn't copied`);
    }
    fs.rmSync(r.home, { recursive: true, force: true });
});

test("files: a zero-downtime site gives its shared folder, without .env", () => {
    const r = runFiles(true, (_dir, home) => {
        const shared = path.join(home, "shop", ".flux", "shop.com", "shared");
        write(path.join(shared, "storage/app/public/a.png"), "png");
        write(path.join(shared, ".env"), "SECRET=1");
        write(path.join(shared, ".env.production"), "SECRET=2");
    });
    assert.equal(r.code, 0, r.out);
    assert.ok(fs.existsSync(path.join(r.dst, "storage/app/public/a.png")));
    assert.equal(fs.existsSync(path.join(r.dst, ".env")), false);
    assert.equal(fs.existsSync(path.join(r.dst, ".env.production")), false);
    fs.rmSync(r.home, { recursive: true, force: true });
});

test("files: nothing to copy is fine", () => {
    const r = runFiles(true, () => undefined);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /no shared folder/);
    fs.rmSync(r.home, { recursive: true, force: true });
});
