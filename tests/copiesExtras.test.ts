import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

process.env.APP_KEY ||= randomBytes(32).toString("base64");

const { verdictOf } = await import("../app/services/DnsCheck.js");
const { envDiff, maskValue } = await import("../app/services/EnvDiff.js");
const { mergeCalls, recentCallsOf, ApiKeyUsage, MAX_RECENT_CALLS } = await import("../app/services/ApiKeys.js");
const { ApiKey } = await import("../app/models/ApiKey.js");
const { Deployment } = await import("../app/models/Deployment.js");
const { cacheSeedBody, readInfo } = await import("../app/services/StagingCopy.js");
const { sweepIsIdle, readSettingsInput, readSettings } = await import("../app/services/Previews.js");
const { concerned } = await import("../app/services/SiteCopiesChannel.js");
const { signSiteDeployTicket, verifySiteDeployTicket } = await import("../app/services/SiteDeployTicket.js");
const { latestDeployments } = await import("../app/services/LatestDeployments.js");

// ---------------------------------------------------------------- DNS

test("DNS: points here, elsewhere or nowhere, and a wildcard is shown as *.base", () => {
    assert.equal(verdictOf("staging.shop.com", ["203.0.113.5"], ["203.0.113.5"]).state, "ok");
    const away = verdictOf("staging.shop.com", ["198.51.100.1"], ["203.0.113.5"]);
    assert.equal(away.state, "elsewhere");
    assert.match(away.message, /198\.51\.100\.1.*203\.0\.113\.5/);
    const none = verdictOf("flux-check-ab12cd34.preview.shop.com", [], ["203.0.113.5"]);
    assert.equal(none.state, "missing");
    assert.equal(none.name, "*.preview.shop.com");
    assert.equal(verdictOf("x.shop.com", [], [], true).state, "unknown");
    assert.equal(verdictOf("x.shop.com", ["2001:DB8::1"], ["2001:db8::1"]).state, "ok", "IPv6 compared without case");
});

// ---------------------------------------------------------------- environment diff

test("env diff: what Flux changed, what is the same, and which outside services are still shared", () => {
    const live = [
        "APP_URL=https://shop.com",
        "DB_DATABASE=shop",
        "DB_PASSWORD=supersecretlivepass",
        "STRIPE_SECRET=sk_live_abcdefghijklmnop1234",
        "MAIL_HOST=smtp.mailgun.org",
        "SENTRY_LARAVEL_DSN=https://k@o1.ingest.sentry.io/1",
        "APP_NAME=Shop",
        "ONLY_LIVE=1",
    ].join("\n");
    const copy = [
        "APP_URL=https://staging.shop.com",
        "DB_DATABASE=shop_staging",
        "DB_PASSWORD=anotherpassword123",
        "STRIPE_SECRET=sk_live_abcdefghijklmnop1234",
        "MAIL_HOST=smtp.mailgun.org",
        "MAIL_MAILER=log",
        "APP_NAME=Shop",
        "SENTRY_LARAVEL_DSN=https://k@o1.ingest.sentry.io/1",
    ].join("\n");
    const { rows, shared } = envDiff(live, copy);
    const by = new Map(rows.map((r) => [r.key, r]));
    assert.equal(by.get("APP_URL")!.state, "changed");
    assert.equal(by.get("APP_NAME")!.state, "same");
    assert.equal(by.get("ONLY_LIVE")!.state, "only_live");
    assert.equal(by.get("MAIL_MAILER")!.state, "only_copy");
    assert.deepEqual(shared, ["STRIPE_SECRET"], "mail is off on the copy, so MAIL_HOST isn't flagged; Sentry isn't a service to swap");
    assert.equal(rows[0].key, "STRIPE_SECRET", "flagged keys come first");
    // Secrets never appear whole.
    const text = JSON.stringify(rows);
    assert.doesNotMatch(text, /supersecretlivepass|sk_live_abcdefghijklmnop1234|anotherpassword123/);
    assert.match(by.get("STRIPE_SECRET")!.copy, /^sk_l…34 \(28 characters\)$/);
    assert.equal(maskValue("DATABASE_URL", "mysql://u:pw123456@db/x"), "mysql://u:***@db/x");
    assert.equal(maskValue("APP_NAME", "Shop"), "Shop");
});

// ---------------------------------------------------------------- API key usage

test("API key usage: buffered in memory, merged newest first, written in one go", async () => {
    const stored = [{ at: 1000, method: "GET", path: "/api/v1/me", status: 200, ip: "1.1.1.1" }];
    const rows: Record<number, any> = { 7: { id: 7, last_used_at: 1000, last_used_ip: "1.1.1.1", recent_calls: JSON.stringify(stored) } };
    const writes: any[] = [];
    Object.assign(ApiKey, {
        find: async (id: number) => (rows[id] ? { ...rows[id] } : null),
        update: async (id: number, patch: any) => {
            writes.push(patch);
            Object.assign(rows[id], patch);
        },
    });

    for (let i = 0; i < 30; i++) ApiKeyUsage.record(7, { at: 2000 + i, method: "POST", path: "/api/v1/sites/1/deploy", status: 202, ip: "2.2.2.2" });
    assert.equal(ApiKeyUsage.pending(7).length, MAX_RECENT_CALLS);
    assert.equal(ApiKeyUsage.pending(7)[0].at, 2029, "newest first");
    assert.equal(writes.length, 0, "nothing written per request");

    await ApiKeyUsage.flush();
    assert.equal(writes.length, 1);
    assert.equal(rows[7].last_used_at, 2029);
    assert.equal(rows[7].last_used_ip, "2.2.2.2");
    const calls = recentCallsOf(rows[7]);
    assert.equal(calls.length, MAX_RECENT_CALLS);
    assert.equal(calls[0].at, 2029);
    assert.equal(ApiKeyUsage.pending(7).length, 0);

    assert.deepEqual(recentCallsOf({ recent_calls: "{broken" }), []);
    assert.equal(mergeCalls([{ at: 5, method: "", path: "", status: 0, ip: "" }], [{ at: 9, method: "", path: "", status: 0, ip: "" }])[0].at, 9);
});

// ---------------------------------------------------------------- package caches

test("package caches: copied from the live home into the copy's, only the cache folders, never a symlinked one", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flux-cache-"));
    const live = path.join(root, "shop");
    const copy = path.join(root, "shop_pr12");
    fs.mkdirSync(path.join(live, ".npm/_cacache"), { recursive: true });
    fs.writeFileSync(path.join(live, ".npm/_cacache/index"), "npm");
    fs.mkdirSync(path.join(live, ".cache/composer/files"), { recursive: true });
    fs.writeFileSync(path.join(live, ".cache/composer/files/pkg.zip"), "zip");
    fs.writeFileSync(path.join(live, ".bash_history"), "secret commands");
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "private"), "nope");
    fs.mkdirSync(path.join(live, ".cargo"), { recursive: true });
    fs.symlinkSync(outside, path.join(live, ".cargo/registry"));
    fs.mkdirSync(copy);

    // Tests don't run as root: run_as just runs the command.
    const body = cacheSeedBody("shop", "shop_pr12", root).replace(/run_as\(\) \{.*\}\n/, 'run_as() { shift; "$@"; }\n');
    const out = execFileSync("bash", ["-c", body], { encoding: "utf8" });
    assert.match(out, /Reused the live site's package caches/);
    assert.equal(fs.readFileSync(path.join(copy, ".npm/_cacache/index"), "utf8"), "npm");
    assert.equal(fs.readFileSync(path.join(copy, ".cache/composer/files/pkg.zip"), "utf8"), "zip");
    assert.equal(fs.existsSync(path.join(copy, ".bash_history")), false, "only cache folders");
    assert.equal(fs.existsSync(path.join(copy, ".cargo/registry")), false, "a symlinked cache is skipped");

    // Nothing to copy: still succeeds.
    const empty = path.join(root, "empty");
    fs.mkdirSync(empty);
    const none = execFileSync("bash", ["-c", cacheSeedBody("empty", "shop_pr12", root).replace(/run_as\(\) \{.*\}\n/, 'run_as() { shift; "$@"; }\n')], { encoding: "utf8" });
    assert.match(none, /no package caches/);
    assert.throws(() => cacheSeedBody("bad user", "x"));
    fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------- previews: data source, idle sweep

test("previews may copy their data from a ready staging copy only", () => {
    const current = readSettings(null);
    const ok = readSettingsInput({ enabled: true, base_domain: "p.shop.com", copy_from: 40 }, current, new Set(), new Set([40]));
    assert.equal(ok.value?.copy_from, 40);
    const bad = readSettingsInput({ enabled: true, base_domain: "p.shop.com", copy_from: 41 }, current, new Set(), new Set([40]));
    assert.ok(bad.errors?.copy_from);
    assert.equal(readInfo(JSON.stringify({ copy_from: "x" })).copy_from, 0);
});

test("the sweep skips rounds while there are no previews, unless something changed or it's been a while", () => {
    const now = 1_000_000;
    assert.equal(sweepIsIdle({ known: 0, dirty: false, lastFull: now - 1000 }, now), true);
    assert.equal(sweepIsIdle({ known: 0, dirty: true, lastFull: now - 1000 }, now), false);
    assert.equal(sweepIsIdle({ known: 2, dirty: false, lastFull: now - 1000 }, now), false);
    assert.equal(sweepIsIdle({ known: -1, dirty: false, lastFull: now - 1000 }, now), false);
    assert.equal(sweepIsIdle({ known: 0, dirty: false, lastFull: now - 6 * 60_000 }, now), false);
});

// ---------------------------------------------------------------- live channel

test("sitecopies: a watched site hears about itself, its copies and new copies; tickets don't cross channels", () => {
    const hub = { siteId: 1, related: new Set([5]) };
    assert.equal(concerned(hub, 1, 0), true);
    assert.equal(concerned(hub, 5, 1), true);
    assert.equal(concerned(hub, 9, 1), true, "a new copy names the live site");
    assert.equal(concerned(hub, 9, 2), false);

    const t = signSiteDeployTicket(3, 1, "sitecopies");
    assert.deepEqual(verifySiteDeployTicket(t, "sitecopies"), { u: 3, s: 1 });
    assert.equal(verifySiteDeployTicket(t, "sitedeploy"), null);
    assert.equal(verifySiteDeployTicket(signSiteDeployTicket(3, 1), "sitecopies"), null);
});

// ---------------------------------------------------------------- one query for many sites

test("latest deployments: one grouped query, and one per site when the adapter has no SQL", async () => {
    const seen: { sql: string; params: unknown[] }[] = [];
    Object.assign(Deployment, {
        getAdapter: () => ({
            all: async (sql: string, params: unknown[]) => {
                seen.push({ sql, params });
                return [{ id: 9, site_id: 1, status: "success" }, { id: 4, site_id: 2, status: "failed" }];
            },
        }),
    });
    const map = await latestDeployments([1, 2, 2], ["status"]);
    assert.equal(seen.length, 1);
    assert.match(seen[0].sql, /MAX\(id\) AS id FROM deployments WHERE site_id IN \(\?, \?\) GROUP BY site_id/);
    assert.deepEqual(seen[0].params, [1, 2]);
    assert.equal(map.get(1)!.status, "success");
    await assert.rejects(() => latestDeployments([1], ["status; drop"]));

    let perSite = 0;
    Object.assign(Deployment, {
        getAdapter: () => ({}),
        query: () => {
            const q: any = { select: () => q, where: () => q, orderBy: () => q, first: async () => ({ id: 1 + perSite, site_id: 1 + perSite++, status: "success" }) };
            return q;
        },
    });
    const fallback = await latestDeployments([1, 2], ["status"]);
    assert.equal(perSite, 2);
    assert.equal(fallback.size, 2);
});
