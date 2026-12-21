import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";

process.env.APP_KEY ||= randomBytes(32).toString("base64");

const { CryptoService } = await import("../app/services/CryptoService.js");
const { Site } = await import("../app/models/Site.js");
const { Deployment } = await import("../app/models/Deployment.js");
const { SourceProvider } = await import("../app/models/SourceProvider.js");
const { Subscription } = await import("../app/models/Subscription.js");
const { ServerLogService } = await import("../app/services/ServerLogService.js");
const { SiteDestroyer } = await import("../app/services/SiteDestroyer.js");
const { SiteDeployer } = await import("../app/services/SiteDeployer.js");
const { StagingCopy, copyDbName, previewUser, readInfo } = await import("../app/services/StagingCopy.js");
const {
    Previews,
    commentBody,
    previewDomain,
    readPullEvent,
    readSettings,
    readSettingsInput,
    stateOf,
    suggestBase,
} = await import("../app/services/Previews.js");

// ---------------------------------------------------------------- settings

test("settings: anything unreadable falls back to safe defaults (off, password on, 3 previews)", () => {
    for (const raw of [null, "", "{broken", "[]", '"x"']) {
        const v = readSettings(raw);
        assert.equal(v.enabled, false);
        assert.equal(v.protect, true);
        assert.equal(v.copy_files, true);
        assert.equal(v.max, 3);
        assert.equal(v.base_domain, "");
    }
    assert.equal(readSettings(JSON.stringify({ max: 99 })).max, 3);
    assert.equal(readSettings(JSON.stringify({ base_domain: "bad domain" })).base_domain, "");
    assert.equal(suggestBase("www.shop.com"), "preview.shop.com");
    assert.equal(previewDomain(12, "preview.shop.com"), "pr-12.preview.shop.com");
});

test("the settings form: a wildcard is accepted as the base, HTTPS needs an email, limits are checked", () => {
    const current = readSettings(null);
    const ok = readSettingsInput({ enabled: true, base_domain: "*.Preview.Shop.com.", database_ids: [4, 4], https: true, ssl_email: "Me@Shop.com", max: 5 }, current, new Set([4]));
    assert.ok(ok.value);
    assert.equal(ok.value.base_domain, "preview.shop.com");
    assert.deepEqual(ok.value.database_ids, [4]);
    assert.equal(ok.value.ssl_email, "me@shop.com");
    assert.equal(ok.value.max, 5);
    assert.ok(CryptoService.decrypt(ok.value.auth_password).length >= 12, "a password is made");

    const bad = readSettingsInput({ enabled: true, base_domain: "nope", database_ids: [7], https: true, ssl_email: "", max: 11 }, current, new Set([4]));
    assert.ok(bad.errors);
    assert.deepEqual(Object.keys(bad.errors).sort(), ["base_domain", "database_ids", "max", "ssl_email"]);

    // The password is kept unless a new one is asked for.
    const again = readSettingsInput({ enabled: true, base_domain: "p.shop.com" }, ok.value, new Set());
    assert.equal(again.value?.auth_password, ok.value.auth_password);
    const fresh = readSettingsInput({ enabled: true, base_domain: "p.shop.com", new_password: true }, ok.value, new Set());
    assert.notEqual(fresh.value?.auth_password, ok.value.auth_password);
});

test("names: the preview's user and database copies end in _pr<number> and stay unique and short", () => {
    assert.equal(previewUser("shop", 12, []), "shop_pr12");
    assert.equal(previewUser("shop", 12, ["shop_pr12"]), "shop_pr122");
    assert.equal(previewUser("a".repeat(32), 7, []).length, 32);
    assert.equal(copyDbName("shop", [], "mysql", "_pr12"), "shop_pr12");
    assert.equal(copyDbName("shop", [], "mysql"), "shop_staging");
    assert.equal(readInfo(JSON.stringify({ suffix: "_pr12" })).suffix, "_pr12");
    assert.equal(readInfo(JSON.stringify({ suffix: "; drop" })).suffix, "_staging");
    assert.equal(readInfo(JSON.stringify({ preview: { number: "x" } })).preview, null);
});

// ---------------------------------------------------------------- deliveries

const ghPr = (action: string, extra: Record<string, unknown> = {}) => ({
    action,
    number: 12,
    repository: { full_name: "acme/shop" },
    pull_request: {
        title: "New checkout\nmore",
        html_url: "https://github.com/acme/shop/pull/12",
        user: { login: "dana" },
        head: { ref: "feature/checkout", sha: "abcdef1234567", repo: { full_name: "acme/shop" } },
        base: { repo: { full_name: "acme/shop" } },
        ...extra,
    },
});

test("GitHub: opened, pushed to and closed are read; forks are spotted; other actions are ignored", () => {
    const open = readPullEvent("github", "pull_request", ghPr("opened"));
    assert.equal(open.action, "open");
    assert.equal(open.number, 12);
    assert.equal(open.title, "New checkout");
    assert.equal(open.branch, "feature/checkout");
    assert.equal(open.fork, false);
    assert.equal(readPullEvent("github", "pull_request", ghPr("synchronize")).action, "update");
    assert.equal(readPullEvent("github", "pull_request", ghPr("closed")).action, "close");
    assert.equal(readPullEvent("github", "pull_request", ghPr("labeled")).action, "ignore");
    assert.equal(readPullEvent("github", "push", {}).action, "ignore");
    const fork = readPullEvent("github", "pull_request", ghPr("opened", { head: { ref: "main", sha: "1", repo: { full_name: "mallory/shop" } } }));
    assert.equal(fork.fork, true);
    const goneFork = readPullEvent("github", "pull_request", ghPr("opened", { head: { ref: "main", sha: "1", repo: null } }));
    assert.equal(goneFork.fork, true, "a deleted fork counts as a fork");
});

test("GitLab: only updates with new commits deploy; merged closes; forks are spotted", () => {
    const mr = (action: string, extra: Record<string, unknown> = {}) => ({
        project: { path_with_namespace: "acme/shop" },
        user: { username: "dana" },
        object_attributes: { action, iid: 7, title: "Fix", url: "https://gitlab.com/acme/shop/-/merge_requests/7", source_branch: "fix", source_project_id: 1, target_project_id: 1, last_commit: { id: "abc" }, ...extra },
    });
    assert.equal(readPullEvent("gitlab", "Merge Request Hook", mr("open")).action, "open");
    assert.equal(readPullEvent("gitlab", "Merge Request Hook", mr("update")).action, "ignore");
    assert.equal(readPullEvent("gitlab", "Merge Request Hook", mr("update", { oldrev: "123" })).action, "update");
    assert.equal(readPullEvent("gitlab", "Merge Request Hook", mr("merge")).action, "close");
    assert.equal(readPullEvent("gitlab", "Merge Request Hook", mr("open", { source_project_id: 2 })).fork, true);
    assert.equal(readPullEvent("gitlab", "Push Hook", {}).action, "ignore");
});

// ---------------------------------------------------------------- the comment

test("the comment follows the preview, changes only when its state does, and never shows the password", () => {
    const ready = { status: "ready", domain: "pr-12.preview.shop.com", ssl_mode: "none" };
    const making = stateOf({ ...ready, status: "creating" }, null, false);
    const building = stateOf(ready, { id: 5, status: "deploying", commit_sha: "abcdef123" }, false);
    const done = stateOf(ready, { id: 5, status: "success", commit_sha: "abcdef123" }, false);
    const https = stateOf({ ...ready, ssl_mode: "letsencrypt", ssl_status: "active" }, { id: 5, status: "success", commit_sha: "abcdef123" }, false);
    const failed = stateOf(ready, { id: 6, status: "failed", commit_sha: "1234567" }, false);
    const removed = stateOf(ready, null, true);
    assert.deepEqual([making.status, building.status, done.status, failed.status, removed.status], ["making", "building", "deployed", "failed", "removed"]);
    assert.equal(new Set([making.key, building.key, done.key, https.key, failed.key, removed.key]).size, 6);
    assert.equal(stateOf(ready, { id: 5, status: "success", commit_sha: "abcdef123" }, false).key, done.key);

    const body = commentBody({ number: 12, state: done, address: "https://pr-12.preview.shop.com", protect: true, pageUrl: "https://flux.example.com/servers/1/sites/9/deploy" });
    assert.match(body, /https:\/\/pr-12\.preview\.shop\.com/);
    assert.match(body, /`abcdef1`/);
    assert.match(body, /user `preview`/);
    assert.doesNotMatch(body, /password[^\s]*:\s*\S{12,}/i);
    const gone = commentBody({ number: 12, state: removed, address: "x", protect: true, pageUrl: "y" });
    assert.doesNotMatch(gone, /Address|Password/);
});

// ---------------------------------------------------------------- webhook, end to end with fake tables

type Row = Record<string, any>;
let sites: Row[] = [];
let deployments: Row[] = [];
const created: Row[] = [];
const destroyed: number[] = [];
const enqueued: number[] = [];
const SECRET = "s3cret-for-tests";

function table(rows: () => Row[]) {
    const query = () => {
        const filters: ((r: Row) => boolean)[] = [];
        let order: [string, string] | null = null;
        const q: any = {
            select: () => q,
            where: (f: string, v: unknown) => (filters.push((r) => r[f] === v || Number(r[f]) === v), q),
            whereIn: (f: string, vs: unknown[]) => (filters.push((r) => vs.includes(r[f])), q),
            whereNull: (f: string) => (filters.push((r) => r[f] == null), q),
            whereNotNull: (f: string) => (filters.push((r) => r[f] != null), q),
            orderBy: (f: string, d: string) => ((order = [f, d]), q),
            get: async () => {
                const out = rows().filter((r) => filters.every((f) => f(r)));
                if (order) {
                    const [f, d] = order;
                    out.sort((a, b) => (a[f] > b[f] ? 1 : -1) * (d === "DESC" ? -1 : 1));
                }
                return out.map((r) => ({ ...r }));
            },
            first: async () => (await q.get())[0] ?? null,
            exists: async () => (await q.get()).length > 0,
            count: async () => (await q.get()).length,
        };
        return q;
    };
    return {
        query,
        where: (f: string, v: unknown) => query().where(f, v),
        find: async (id: number) => {
            const r = rows().find((x) => Number(x.id) === Number(id));
            return r ? { ...r } : null;
        },
        update: async (id: number, patch: Row) => {
            const r = rows().find((x) => Number(x.id) === Number(id));
            if (r) Object.assign(r, patch);
        },
    };
}

beforeEach(() => {
    const settings = {
        enabled: true,
        base_domain: "preview.shop.com",
        database_ids: [],
        copy_files: true,
        protect: true,
        auth_password: CryptoService.encrypt("pw-for-tests"),
        https: false,
        ssl_email: "",
        max: 2,
        comment: false,
        user_id: 3,
        webhook_secret: CryptoService.encrypt(SECRET),
        webhook_id: "77",
    };
    sites = [
        {
            id: 1, user_id: 3, team_id: 10, server_id: 5, source_control_id: 8, type: "laravel", domain: "shop.com", isolated_user: "shop",
            status: "ready", repository: "acme/shop", branch: "main", origin: null, staging_of: null, preview_number: null,
            preview_settings: JSON.stringify(settings), deploy_script: "", port: 0,
        },
    ];
    deployments = [];
    created.length = 0;
    destroyed.length = 0;
    enqueued.length = 0;
    Object.assign(Site, table(() => sites), {
        onServer: async (serverId: number) => sites.filter((s) => s.server_id === serverId),
    });
    Object.assign(Deployment, table(() => deployments));
    Object.assign(SourceProvider, { find: async () => ({ id: 8, kind: "github", token: CryptoService.encrypt("t") }) });
    Object.assign(ServerLogService, { record: async () => undefined });
    Object.assign(Subscription, { all: async () => [] });
    Object.assign(SiteDestroyer, { start: (id: number) => destroyed.push(id) });
    Object.assign(SiteDeployer, {
        enqueue: async (siteId: number) => {
            enqueued.push(siteId);
            const row = { id: 100 + enqueued.length, site_id: siteId, status: "queued" };
            deployments.push(row);
            return row;
        },
    });
    Object.assign(StagingCopy, {
        create: async (live: Row, input: Row) => {
            const row = {
                id: 50 + created.length, user_id: input.userId, team_id: live.team_id, server_id: live.server_id, domain: input.domain,
                isolated_user: input.isolatedUser, status: "creating", branch: input.branch, repository: live.repository, staging_of: live.id,
                preview_number: input.preview?.number ?? null, ssl_mode: "none", source_control_id: live.source_control_id,
                staging_info: JSON.stringify({ preview: input.preview, suffix: input.suffix, protect: input.protect, task: { state: "running", started_at: Date.now() } }),
            };
            created.push(input);
            sites.push(row);
            return { id: row.id, server_id: row.server_id, domain: row.domain };
        },
    });
});

function deliver(body: unknown, opts: { event?: string; secret?: string; siteId?: number } = {}) {
    const raw = JSON.stringify(body);
    const sig = "sha256=" + createHmac("sha256", opts.secret ?? SECRET).update(raw).digest("hex");
    return Previews.handle(opts.siteId ?? 1, { "x-hub-signature-256": sig, "x-github-event": opts.event ?? "pull_request" }, raw, body);
}

test("webhook: a bad signature is refused and an unknown site looks like nothing is there", async () => {
    assert.equal((await deliver(ghPr("opened"), { secret: "wrong" })).status, 401);
    assert.equal((await deliver(ghPr("opened"), { siteId: 999 })).status, 404);
    assert.equal((await deliver({ zen: "hi" }, { event: "ping" })).status, 200);
    assert.equal(created.length, 0);
});

test("webhook: opening makes a preview named after the request, on its branch, with the shared password", async () => {
    const answer = await deliver(ghPr("opened"));
    assert.equal(answer.status, 202);
    assert.equal(answer.body.created, true);
    assert.equal(created.length, 1);
    const input = created[0];
    assert.equal(input.domain, "pr-12.preview.shop.com");
    assert.equal(input.branch, "feature/checkout");
    assert.equal(input.isolatedUser, "shop_pr12");
    assert.equal(input.suffix, "_pr12");
    assert.equal(input.authUser, "preview");
    assert.equal(input.authPassword, "pw-for-tests");
    assert.equal(input.userId, 3, "recorded as the admin who turned previews on");
    assert.equal(input.preview.number, 12);

    // While it is being made, a push changes nothing (its first deploy pulls the newest commit).
    const push = await deliver(ghPr("synchronize"));
    assert.equal(push.body.deployed, false);
    assert.equal(created.length, 1);

    // Ready: a push deploys it, and a second push reuses the queued deploy.
    sites.find((s) => s.id === 50)!.status = "ready";
    assert.equal((await deliver(ghPr("synchronize"))).body.deployed, true);
    assert.equal((await deliver(ghPr("synchronize"))).body.deployed, false);
    assert.deepEqual(enqueued, [50]);
});

test("webhook: forks, the live branch, other repositories and the limit get no preview", async () => {
    const fork = await deliver(ghPr("opened", { head: { ref: "x", sha: "1", repo: { full_name: "mallory/shop" } } }));
    assert.match(String(fork.body.reason), /forks/);
    const live = await deliver(ghPr("opened", { head: { ref: "main", sha: "1", repo: { full_name: "acme/shop" } } }));
    assert.match(String(live.body.reason), /branch/);
    const other = await deliver({ ...ghPr("opened"), repository: { full_name: "acme/other" } });
    assert.match(String(other.body.reason), /deploys acme\/shop/);
    assert.equal(created.length, 0);

    await deliver({ ...ghPr("opened"), number: 1 });
    await deliver({ ...ghPr("opened"), number: 2 });
    const third = await deliver({ ...ghPr("opened"), number: 3 });
    assert.match(String(third.body.reason), /already has 2 previews/);
    assert.equal(created.length, 2);
});

test("webhook + sweep: closing marks the preview, and the sweep deletes it once nothing runs on it", async () => {
    await deliver(ghPr("opened"));
    const preview = sites.find((s) => s.id === 50)!;
    preview.status = "ready";
    deployments.push({ id: 7, site_id: 50, status: "deploying" });

    const answer = await deliver(ghPr("closed"));
    assert.equal(answer.body.closing, true);
    assert.ok(readInfo(preview.staging_info).preview!.closed_at > 0);

    // A deploy is running: it is asked to stop, nothing is deleted yet.
    await Previews.sync(true);
    assert.equal(deployments[0].cancel_requested, 1);
    assert.deepEqual(destroyed, []);

    deployments[0].status = "cancelled";
    await Previews.sync(true);
    assert.deepEqual(destroyed, [50]);
    assert.equal(preview.status, "deleting");
});

test("sweep: previews of a site whose previews were turned off are deleted too", async () => {
    await deliver(ghPr("opened"));
    const preview = sites.find((s) => s.id === 50)!;
    preview.status = "ready";
    sites[0].preview_settings = JSON.stringify({ ...JSON.parse(sites[0].preview_settings), enabled: false });
    await Previews.sync(true);
    assert.deepEqual(destroyed, [50]);
});
