import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { ApiKey } from "../app/models/ApiKey.js";
import { TeamService } from "../app/services/TeamService.js";
import {
    KEY_PATTERN,
    allowsSite,
    apiAuth,
    expiresAtFor,
    generateKey,
    hashKey,
    isExpired,
    keyOf,
    prefixOf,
    publicKey,
    readNewKey,
    siteIdsOf,
    ApiKeyUsage,
} from "../app/services/ApiKeys.js";

// ---------------------------------------------------------------- the key itself

test("a key is flux_ and 40 letters and digits, different every time, and only its hash is kept", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 300; i++) {
        const key = generateKey();
        assert.match(key, KEY_PATTERN);
        seen.add(key);
    }
    assert.equal(seen.size, 300);

    const key = generateKey();
    assert.equal(hashKey(key), hashKey(key));
    assert.match(hashKey(key), /^[0-9a-f]{64}$/);
    assert.notEqual(hashKey(key), hashKey(generateKey()));
    assert.equal(prefixOf("flux_abcdefGHIJKL"), "flux_abcdef");
});

test("the characters are spread evenly (no modulo bias toward the first letters)", () => {
    const counts = new Map<string, number>();
    for (let i = 0; i < 2000; i++) for (const c of generateKey().slice(5)) counts.set(c, (counts.get(c) ?? 0) + 1);
    assert.equal(counts.size, 62);
    const expected = (2000 * 40) / 62;
    for (const [c, n] of counts) assert.ok(Math.abs(n - expected) < expected * 0.25, `${c}: ${n}`);
});

test("sites: null is every site, a list is only those, and anything unreadable is none", () => {
    assert.equal(siteIdsOf({ site_ids: null }), null);
    assert.equal(allowsSite({ site_ids: null }, 99), true);
    assert.deepEqual(siteIdsOf({ site_ids: "[3,5]" }), [3, 5]);
    assert.equal(allowsSite({ site_ids: "[3,5]" }, 5), true);
    assert.equal(allowsSite({ site_ids: "[3,5]" }, 4), false);
    assert.deepEqual(siteIdsOf({ site_ids: "{broken" }), []);
    assert.equal(allowsSite({ site_ids: "{broken" }, 3), false);
    assert.equal(allowsSite({ site_ids: '"all"' }, 3), false);
});

test("the create form: a name is needed, sites are all or a list, and only the offered expiries", () => {
    const ok = readNewKey({ name: "  GitHub   Actions ", site_ids: [4, 4, 9], expires_in_days: 90 });
    assert.ok("input" in ok);
    assert.deepEqual(ok.input, { name: "GitHub Actions", canDeploy: true, canReadLogs: false, siteIds: [4, 9], expiresInDays: 90 });

    const all = readNewKey({ name: "CI", site_ids: "all", can_deploy: false, can_read_logs: true });
    assert.ok("input" in all);
    assert.equal(all.input.siteIds, null);
    assert.equal(all.input.canDeploy, false);
    assert.equal(all.input.canReadLogs, true);
    assert.equal(all.input.expiresInDays, 0);

    const bad = readNewKey({ name: "", site_ids: [], expires_in_days: 7 });
    assert.ok("errors" in bad);
    assert.deepEqual(Object.keys(bad.errors).sort(), ["expires_in_days", "name", "site_ids"]);
    const badIds = readNewKey({ name: "x", site_ids: ["1; drop"] });
    assert.ok("errors" in badIds && badIds.errors.site_ids);
    const longName = readNewKey({ name: "x".repeat(81) });
    assert.ok("errors" in longName && longName.errors.name);
});

test("expiry: 0 never expires; a date in the past has", () => {
    const now = 1_800_000_000_000;
    assert.equal(expiresAtFor(0, now), null);
    assert.equal(expiresAtFor(30, now), now + 30 * 86_400_000);
    assert.equal(isExpired({ expires_at: null }, now), false);
    assert.equal(isExpired({ expires_at: now + 1 }, now), false);
    assert.equal(isExpired({ expires_at: now }, now), true);
});

test("a listed key never carries its hash", () => {
    const view = publicKey({ id: 1, team_id: 2, user_id: 3, name: "CI", prefix: "flux_abc123", token_hash: "f".repeat(64), can_deploy: 1, can_read_logs: 0, site_ids: null, last_used_at: null, last_used_ip: null, expires_at: null, created_at: "", updated_at: "" }, "Ada");
    assert.equal(JSON.stringify(view).includes("f".repeat(64)), false);
    assert.equal(view.created_by, "Ada");
    assert.equal(view.can_deploy, true);
});

// ---------------------------------------------------------------- a request with a key

let keys: any[];
let members: any[];

beforeEach(() => {
    keys = [];
    members = [];
    Object.assign(ApiKey, {
        query: () => {
            let list = keys;
            const q: any = {
                where: (k: string, v: unknown) => ((list = list.filter((r) => r[k] === v)), q),
                first: async () => (list[0] ? { ...list[0] } : null),
            };
            return q;
        },
        find: async (id: number) => {
            const row = keys.find((r) => r.id === id);
            return row ? { ...row } : null;
        },
        update: async (id: number, v: any) => void Object.assign(keys.find((r) => r.id === id), v),
    });
    (TeamService as any).membership = async (teamId: number, userId: number) =>
        members.find((m) => m.team_id === teamId && m.user_id === userId) ?? null;
});

function call(headers: Record<string, string>, extra: Record<string, unknown> = {}) {
    const res: any = { code: 200, body: undefined, headers: {} as Record<string, string> };
    res.status = (c: number) => ((res.code = c), res);
    res.json = (b: unknown) => ((res.body = b), res);
    res.setHeader = (n: string, v: string) => void (res.headers[n] = v);
    const req: any = { headers, ip: `10.0.0.${Math.floor(Math.random() * 250)}`, ...extra };
    let seen: any = null;
    const run = apiAuth(async (r: any) => {
        seen = { user: r.user, key: keyOf(r) };
    });
    return { req, res, run: () => run(req, res), seen: () => seen };
}

function addKey(over: Record<string, unknown> = {}) {
    const key = generateKey();
    keys.push({ id: keys.length + 1, team_id: 5, user_id: 8, name: "CI", prefix: prefixOf(key), token_hash: hashKey(key), can_deploy: 1, can_read_logs: 0, site_ids: null, last_used_at: null, last_used_ip: null, expires_at: null, ...over });
    return key;
}

test("a good key: the handler sees the team, the creator and a member's role, never an admin's", async () => {
    const key = addKey();
    members.push({ team_id: 5, user_id: 8, role: "admin" });
    const c = call({ authorization: `Bearer ${key}` });
    await c.run();
    assert.equal(c.res.code, 200);
    assert.deepEqual(c.seen().user, { userId: 8, teamId: 5, teamRole: "member", apiKeyId: 1 });
    assert.equal(c.seen().key.id, 1);
    // Recorded in memory (with the answer's status), written by the next flush, not by the request.
    assert.equal(ApiKeyUsage.pending(1)[0].status, 200);
    assert.ok(!keys[0].last_used_at, "nothing written during the request");
    await ApiKeyUsage.flush();
    assert.ok(keys[0].last_used_at > 0, "last use is recorded");
});

test("no key, a malformed one, an unknown one: 401, and the handler never runs", async () => {
    for (const headers of [{}, { authorization: "Bearer nope" }, { authorization: `Basic ${generateKey()}` }, { authorization: `Bearer ${generateKey()}` }]) {
        const c = call(headers as Record<string, string>);
        await c.run();
        assert.equal(c.res.code, 401, JSON.stringify(headers));
        assert.equal(c.seen(), null);
        assert.ok(c.res.body.error && c.res.body.code);
    }
});

test("a browser's session cookie doesn't stand in for a key", async () => {
    const c = call({}, { cookies: { tylix_access_token: "a-valid-session" } });
    await c.run();
    assert.equal(c.res.code, 401);
    assert.equal(c.res.body.code, "NO_KEY");
});

test("an expired key, or one whose creator is no longer an owner or admin, stops working", async () => {
    const expired = addKey({ expires_at: Date.now() - 1000 });
    members.push({ team_id: 5, user_id: 8, role: "owner" });
    let c = call({ authorization: `Bearer ${expired}` });
    await c.run();
    assert.equal(c.res.body.code, "EXPIRED_KEY");

    const demoted = addKey({ user_id: 9 });
    members.push({ team_id: 5, user_id: 9, role: "member" });
    c = call({ authorization: `Bearer ${demoted}` });
    await c.run();
    assert.equal(c.res.body.code, "CREATOR_GONE");

    const left = addKey({ user_id: 10 });
    c = call({ authorization: `Bearer ${left}` });
    await c.run();
    assert.equal(c.res.body.code, "CREATOR_GONE");
    assert.equal(c.seen(), null);
});

test("a malformed key is refused without asking the database", async () => {
    let asked = 0;
    const original = (ApiKey as any).query;
    (ApiKey as any).query = () => ((asked++), original());
    const c = call({ authorization: "Bearer flux_short" });
    await c.run();
    assert.equal(c.res.body.code, "BAD_KEY");
    assert.equal(asked, 0);
});
