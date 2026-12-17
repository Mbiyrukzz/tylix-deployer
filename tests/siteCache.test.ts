import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLEAN_BODY, cacheScript, parseCacheOutput, policyOf, readPolicyInput } from "../app/services/SiteCache.js";

// The cleanup body, run for real against a fake site home in a temp folder
// (the body only touches /home/<user>; here "home" is the temp folder).
function fakeSite() {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "flux-cache-"));
    const live = path.join(home, "acme.test");
    const base = path.join(home, ".flux", "acme.test");
    const file = (rel: string, kb: number, daysOld = 0) => {
        const p = path.join(home, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, Buffer.alloc(kb * 1024, 1));
        if (daysOld) {
            const t = new Date(Date.now() - daysOld * 86_400_000);
            fs.utimesSync(p, t, t);
        }
        return p;
    };
    // zero-downtime build cache (cargo), old and fresh entries
    file(".flux/acme.test/cache/cargo-target/release/deps/libold-1.rlib", 600, 40);
    file(".flux/acme.test/cache/cargo-target/release/deps/libnew-2.rlib", 300);
    file(".flux/acme.test/cache/cargo-target/release/incremental/app-x/s-1/query.bin", 400);
    file(".flux/acme.test/cache/cargo-target/release/app", 50);
    // a site deployed in place: its binary must stay
    const binary = file("acme.test/target/release/app", 50, 60);
    file("acme.test/target/release/deps/libold-3.rlib", 500, 40);
    file("acme.test/target/release/build/serde-abc/out/x", 200);
    // tool caches and logs
    file(".cache/go-build/ab/abcdef-d", 300);
    file(".npm/_cacache/content-v2/sha512/aa/old", 100, 40);
    const oldLog = file("acme.test/storage/logs/tylix-2026-10-01.log", 4, 40);
    const liveLog = file("acme.test/storage/logs/tylix.log", 4, 40);
    file(".flux/acme.test/shared/storage/logs/laravel-2026-10-02.log", 4, 40);
    return { home, live, base, binary, oldLog, liveLog };
}

function run(site: ReturnType<typeof fakeSite>, mode: string, maxMb: number, ageDays = 14) {
    const body = CLEAN_BODY.replace('H="/home/$SITE_USER"', `H="${site.home}"`);
    const out = execFileSync("bash", ["-s"], {
        input: body,
        env: {
            PATH: process.env.PATH,
            SITE_USER: "acme",
            LIVE: site.live,
            CACHE: path.join(site.base, "cache"),
            SHARED: path.join(site.base, "shared"),
            APP_DIR: "",
            MODE: mode,
            MAX_KB: String(maxMb * 1024),
            AGE_DAYS: String(ageDays),
        },
    }).toString();
    const report = parseCacheOutput(out);
    assert.ok(report && report !== "busy", out);
    return report;
}

const exists = (site: { home: string }, rel: string) => fs.existsSync(path.join(site.home, rel));

test("trim under the limit: only old entries and dated logs go", () => {
    const site = fakeSite();
    try {
        const report = run(site, "trim", 100_000);
        assert.ok(!exists(site, ".flux/acme.test/cache/cargo-target/release/deps/libold-1.rlib"));
        assert.ok(exists(site, ".flux/acme.test/cache/cargo-target/release/deps/libnew-2.rlib"));
        assert.ok(exists(site, ".flux/acme.test/cache/cargo-target/release/incremental/app-x/s-1/query.bin"));
        assert.ok(!exists(site, "acme.test/target/release/deps/libold-3.rlib"));
        assert.ok(fs.existsSync(site.binary), "the release binary stays");
        assert.ok(!fs.existsSync(site.oldLog), "dated logs older than the limit go");
        assert.ok(fs.existsSync(site.liveLog), "the current log stays");
        assert.equal(report.logsRemoved, 2);
        assert.deepEqual(report.steps, ["age"]);
        assert.ok(report.afterMb < report.beforeMb);
    } finally {
        fs.rmSync(site.home, { recursive: true, force: true });
    }
});

test("trim stops as soon as it is under the limit", () => {
    const site = fakeSite();
    try {
        // About 1.3 MB after the age step; dropping incremental data (0.4 MB) is enough for 1 MB.
        const report = run(site, "trim", 1);
        assert.deepEqual(report.steps, ["age", "incremental"]);
        assert.ok(exists(site, ".cache/go-build"));
        assert.ok(exists(site, ".flux/acme.test/cache/cargo-target/release/deps/libnew-2.rlib"));
    } finally {
        fs.rmSync(site.home, { recursive: true, force: true });
    }
});

test("trim far over the limit: incremental, then tool caches, then build caches, keeping the binary", () => {
    const site = fakeSite();
    try {
        const report = run(site, "trim", 0);
        assert.deepEqual(report.steps, ["age", "incremental", "tools", "build"]);
        assert.ok(!exists(site, ".flux/acme.test/cache/cargo-target"));
        assert.ok(!exists(site, ".cache/go-build"));
        assert.ok(!exists(site, "acme.test/target/release/build"));
        assert.ok(fs.existsSync(site.binary));
        assert.equal(report.afterMb, 0);
    } finally {
        fs.rmSync(site.home, { recursive: true, force: true });
    }
});

test("all empties every build cache but keeps logs and the binary; measure touches nothing", () => {
    const site = fakeSite();
    try {
        const before = run(site, "measure", 1);
        assert.deepEqual(before.steps, []);
        assert.equal(before.beforeMb, before.afterMb);
        assert.ok(exists(site, ".flux/acme.test/cache/cargo-target/release/deps/libold-1.rlib"));

        const report = run(site, "all", 100_000);
        assert.deepEqual(report.steps, ["all"]);
        assert.equal(report.afterMb, 0);
        assert.ok(fs.existsSync(site.binary));
        assert.ok(fs.existsSync(site.oldLog), "Clear cache leaves logs alone");
    } finally {
        fs.rmSync(site.home, { recursive: true, force: true });
    }
});

test("the script refuses a site without its own user, and quotes every value", () => {
    const script = cacheScript({ isolated_user: "acme", domain: "acme.test", app_directory: "../etc" }, "trim", policyOf({}));
    assert.match(script, /APP_DIR=''/, "a path with .. is dropped");
    assert.match(script, /case "\$SITE_USER" in ""\|root\)/);
    assert.equal(parseCacheOutput("FLUX_CACHE BUSY\n"), "busy");
    assert.equal(parseCacheOutput("garbage"), null);
});

test("settings: defaults and checks", () => {
    assert.deepEqual(policyOf({}), { autoClean: true, maxMb: 5120, maxAgeDays: 14 });
    assert.deepEqual(policyOf({ cache_auto_clean: 0, cache_max_mb: 2048, cache_max_age_days: 3 }), { autoClean: false, maxMb: 2048, maxAgeDays: 3 });
    const bad = readPolicyInput({ auto_clean: "yes", max_mb: 10, max_age_days: 0 });
    assert.ok("errors" in bad);
    assert.deepEqual(Object.keys(bad.errors).sort(), ["auto_clean", "max_age_days", "max_mb"]);
    const good = readPolicyInput({ auto_clean: true, max_mb: 8192, max_age_days: 30 });
    assert.ok("policy" in good && good.policy.maxMb === 8192);
});
