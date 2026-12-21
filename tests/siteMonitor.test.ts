import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo, LookupFunction } from "node:net";
import { Deployment } from "../app/models/Deployment.js";
import { ServerHealth } from "../app/models/ServerHealth.js";
import { Site } from "../app/models/Site.js";
import { SiteHealth } from "../app/models/SiteHealth.js";
import { siteDownText, siteReason } from "../app/services/AlertRules.js";
import { ServerMonitor } from "../app/services/ServerMonitor.js";
import { SiteMonitor, siteUrl } from "../app/services/SiteMonitor.js";
import { isPublicAddress, probeSite, type SiteFailure } from "../app/services/SiteProbe.js";

const MIN = 60_000;

test("only public addresses are requested", async () => {
    for (const a of ["1.1.1.1", "91.189.91.83", "172.32.0.1", "2606:4700::1111", "::ffff:1.1.1.1"]) assert.equal(isPublicAddress(a), true, a);
    for (const a of [
        "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1",
        "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::7f00:1", "2002:7f00:1::", "nonsense", "",
    ]) assert.equal(isPublicAddress(a), false, a);

    let hit = 0;
    const s = http.createServer((_q, r) => (hit++, r.end())).listen(0, "127.0.0.1");
    await new Promise((r) => s.once("listening", r));
    const port = (s.address() as AddressInfo).port;
    for (const host of ["localhost", "127.0.0.1", "[::1]", "2130706433", "0x7f.1"]) {
        assert.equal((await probeSite(`http://${host}:${port}/`)).failure, "private", host);
    }
    assert.equal(hit, 0, "nothing internal was reached");
    s.close();
});

test("any answer below 500 works; redirects aren't followed and slow sites time out", async () => {
    const seen: string[] = [];
    const s = http.createServer((q, r) => {
        seen.push(q.url!);
        if (q.url === "/slow") return;
        r.writeHead(Number(q.url!.slice(1)), { location: "/200" }).end("body");
    }).listen(0, "127.0.0.1");
    await new Promise((r) => s.once("listening", r));
    const lookup: LookupFunction = (_h, o, cb) => (o.all ? (cb as any)(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4));
    const at = (p: string, timeoutMs = 2000) => probeSite(`http://site.test:${(s.address() as AddressInfo).port}/${p}`, { lookup, timeoutMs });
    for (const code of ["200", "301", "401", "404"]) assert.equal((await at(code)).failure, "", code);
    for (const code of ["500", "502", "503"]) assert.deepEqual([(await at(code)).failure, (await at(code)).status], ["http", Number(code)]);
    assert.ok(!seen.includes("/"), "no redirect was followed");
    assert.equal((await at("slow", 100)).failure, "timeout");
    const port = (s.address() as AddressInfo).port;
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
    assert.equal((await probeSite(`http://site.test:${port}/`, { lookup })).failure, "refused");
    const gone: LookupFunction = (_h, _o, cb) => cb(Object.assign(new Error("x"), { code: "ENOTFOUND" }), "", 4);
    assert.equal((await probeSite("http://site.test/", { lookup: gone })).failure, "dns");
});

test("https only once the certificate is in place", () => {
    const site = { domain: "a.com", ssl_mode: "letsencrypt", ssl_status: "active" };
    assert.equal(siteUrl(site), "https://a.com/");
    assert.equal(siteUrl({ ...site, ssl_status: "working" }), "http://a.com/");
    assert.equal(siteUrl({ ...site, ssl_mode: "none" }), "http://a.com/");
});

test("every reason is a full sentence", () => {
    for (const why of ["dns", "private", "certificate", "timeout", "refused"]) assert.match(siteReason(why, 0), /^[A-Z].*\.$/);
    assert.match(siteReason("http", 502), /error 502: the web server runs/);
    assert.match(siteReason("http", 500), /error 500\./);
    assert.match(siteDownText("a.com", "http", 500, 0).title, /^Site is down: a\.com$/);
});

// ---- the monitor, against in-memory tables ----

let sites: any[];
let health: any[];
let servers: any[];
let deploys: any[];
let alerts: any[];
let answer: { failure: SiteFailure; status: number; ms: number };
let online: boolean;
let clock = 1_800_000_000_000;

const table = (rows: () => any[]) => ({
    all: async () => rows().map((r) => ({ ...r })),
    query: () => {
        let list = rows();
        const q: any = {
            select: () => q,
            where: (k: string, v: unknown) => ((list = list.filter((r) => r[k] === v)), q),
            whereIn: (k: string, v: unknown[]) => ((list = list.filter((r) => v.includes(r[k]))), q),
            get: async () => list.map((r) => ({ ...r })),
            first: async () => (list[0] ? { ...list[0] } : null),
        };
        return q;
    },
    create: async (v: any) => void rows().push({ id: rows().length + 1, ...v }),
    update: async (id: number, v: any) => void Object.assign(rows().find((r) => r.id === id), v),
    delete: async (id: number) => void rows().splice(rows().findIndex((r) => r.id === id), 1),
});

const UP = { failure: "" as const, status: 200, ms: 40 };
const DOWN = { failure: "http" as const, status: 502, ms: 5 };
const raise = async (a: any) => (alerts.push(a), "queued" as const);
/** A check each minute, like Alerts does. */
async function minutes(n: number) {
    for (let i = 0; i < n; i++) await SiteMonitor.check(raise, (clock += MIN));
}

beforeEach(() => {
    sites = [{ id: 1, user_id: 1, team_id: 5, server_id: 9, domain: "a.com", status: "ready", deploy_status: "idle", ssl_mode: "none", ssl_status: "idle" }];
    [health, servers, deploys, alerts] = [[], [], [], []];
    answer = UP;
    online = true;
    clock += 24 * 60 * MIN;
    Object.assign(Site, table(() => sites));
    Object.assign(SiteHealth, table(() => health));
    Object.assign(ServerHealth, table(() => servers));
    Object.assign(Deployment, table(() => deploys));
    SiteMonitor.probe = async () => answer;
    ServerMonitor.fluxIsOnline = async () => online;
});

test("one alert when a site goes down, one when it is back", async () => {
    await minutes(6);
    assert.deepEqual([health[0].state, health[0].watched, health[0].status_code], ["up", 1, 200]);
    answer = DOWN;
    await minutes(6);
    assert.equal(health[0].state, "failing");
    assert.equal(alerts.length, 0, "not after a few minutes");
    await minutes(30);
    assert.equal(health[0].state, "down");
    assert.deepEqual(alerts.map((a) => [a.title, a.event, a.teamId, a.path]), [["Site is down: a.com", "site", 5, "/servers/9/sites/1"]]);
    assert.match(alerts[0].message, /error 502/);
    answer = UP;
    await minutes(6);
    assert.equal(health[0].state, "up");
    assert.equal(alerts.length, 2);
    assert.match(alerts[1].title, /back: a\.com/);
});

test("a site that never worked, or is being deployed, doesn't go down", async () => {
    answer = { failure: "dns", status: 0, ms: 3 };
    await minutes(30);
    assert.deepEqual([health[0].state, health[0].reason, alerts.length], ["unseen", "dns", 0]);

    answer = UP;
    await minutes(6);
    answer = DOWN;
    sites[0].deploy_status = "deploying";
    const beat = { id: 1, site_id: 1, status: "deploying", started_at: new Date(clock).toISOString(), heartbeat_at: new Date(clock + 30 * MIN).toISOString() };
    deploys = [beat];
    await minutes(30);
    assert.deepEqual([health[0].state, alerts.length], ["up", 0]);
    await minutes(20); // its runner died: the site counts again
    assert.deepEqual([health[0].state, alerts.length], ["down", 1]);
});

test("when the server is unreachable too, its alert is enough", async () => {
    await minutes(6);
    answer = { failure: "timeout", status: 0, ms: 15000 };
    servers = [{ id: 1, server_id: 9, failures: 4, alerted: 1, down_since: clock }];
    await minutes(40);
    assert.deepEqual([health[0].state, alerts.length], ["down", 0]);
    servers[0] = { ...servers[0], failures: 0, alerted: 0, down_since: 0 };
    await minutes(6);
    assert.equal(alerts.length, 1, "the server is back and the site isn't");
});

test("no site is blamed for Flux being offline, and a new domain starts over", async () => {
    await minutes(6);
    answer = { failure: "dns", status: 0, ms: 3 };
    online = false;
    await minutes(30);
    assert.deepEqual([health[0].state, health[0].failures, alerts.length], ["up", 0, 0]);
    online = true;
    sites[0].domain = "b.com";
    await minutes(30);
    assert.deepEqual([health[0].state, health[0].url, alerts.length, health.length], ["unseen", "http://b.com/", 0, 1]);
    sites = [];
    await minutes(1);
    assert.equal(health.length, 0, "a deleted site leaves nothing behind");
});

test("turned off: no alert, until it is turned on during the outage", async () => {
    await minutes(6);
    answer = DOWN;
    for (let i = 0; i < 30; i++) await SiteMonitor.check(async () => "off", (clock += MIN));
    assert.deepEqual([health[0].state, health[0].alerted], ["down", 0]);
    await minutes(6);
    assert.equal(alerts.length, 1);
});
