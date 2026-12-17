import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { routes, serverTarget, siteTarget } from "../app/routes/legacy-urls.js";

// The old query-string URLs (/servers/server-backups?id=3) and where they go now.
test("old server URLs map to /servers/:id/...", () => {
    assert.equal(serverTarget("detail", "35", null), "/servers/35");
    assert.equal(serverTarget("detail", null, "12"), "/servers/provisioning/12");
    assert.equal(serverTarget("detail", null, null), "/servers");
    assert.equal(serverTarget("backups", "35", null), "/servers/35/backups");
    assert.equal(serverTarget("sites", "35", null), "/servers/35/sites");
    assert.equal(serverTarget("cron-jobs", null, null), "/servers");
    assert.equal(serverTarget("nonsense", "35", null), null);
});

test("old site URLs go to the sites page, which finds the site's server", () => {
    assert.equal(siteTarget("detail", "9"), "/sites?open=9");
    assert.equal(siteTarget("deploy", "9"), "/sites?open=9&tab=deploy");
    assert.equal(siteTarget("deploy", null), "/sites");
    assert.equal(siteTarget("create", "9"), null);
});

// Every page an old URL is sent to exists under app/pages/_app/servers.
test("each new URL has a page", () => {
    const pages = path.resolve("app/pages/_app/servers");
    for (const tab of ["backups", "cron-jobs", "databases", "firewall", "import", "logs", "packages", "settings", "ssh-keys", "terminal", "workers"]) {
        assert.ok(fs.existsSync(path.join(pages, "[id]", `${tab}.tyx`)), tab);
    }
    assert.ok(fs.existsSync(path.join(pages, "[id]", "Index.tyx")));
    assert.ok(fs.existsSync(path.join(pages, "[id]", "sites", "Index.tyx")));
    assert.ok(fs.existsSync(path.join(pages, "[id]", "sites", "create.tyx")));
    assert.ok(fs.existsSync(path.join(pages, "provisioning", "[id].tyx")));
    for (const tab of ["Index", "commands", "deploy", "logs", "redirects", "settings", "ssl", "terminal"]) {
        assert.ok(fs.existsSync(path.join(pages, "[id]", "sites", "[siteId]", `${tab}.tyx`)), tab);
    }
});

test("the handlers redirect, keeping other query parameters", async () => {
    const handlers = new Map<string, (req: unknown, res: unknown) => Promise<unknown>>();
    await routes({ get: (p: string, h: (req: unknown, res: unknown) => Promise<unknown>) => handlers.set(p, h) } as never);
    const call = async (url: string) => {
        const headers: Record<string, string> = {};
        const res = { statusCode: 0, setHeader: (k: string, v: string) => (headers[k] = v), end: () => {} };
        await handlers.get(url.split("?")[0])!({ url }, res);
        return [res.statusCode, headers.Location];
    };
    assert.deepEqual(await call("/servers/server-logs?id=4&entry=x"), [301, "/servers/4/logs?entry=x"]);
    assert.deepEqual(await call("/servers/server-detail?provision=7"), [301, "/servers/provisioning/7"]);
    assert.deepEqual(await call("/servers/site-create?id=4"), [301, "/servers/4/sites/create"]);
    assert.deepEqual(await call("/servers/site-logs?id=9"), [302, "/sites?open=9&tab=logs"]);
    assert.deepEqual(await call("/servers/site-logs?id=9x"), [302, "/sites"]);
});
