import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { teamIdOf, requireTeam, roleOf, hasRole, requireRole, teamIdOfRow, sameTeam } from "../app/services/TeamScope.js";

// ---------------------------------------------------------------- helpers

function fakeRes() {
    const res = { code: 200, body: undefined as unknown, status(c: number) { res.code = c; return res; }, json(b: unknown) { res.body = b; return res; } };
    return res;
}
const req = (user: Record<string, unknown> | undefined) => ({ user }) as any;

test("requireTeam answers 503 when the team wasn't loaded, never guessing one", () => {
    for (const user of [undefined, {}, { teamId: 0 }, { teamId: -3 }, { teamId: "abc" }, { teamId: 1.5 }]) {
        const res = fakeRes();
        assert.equal(requireTeam(req(user), res as any), null);
        assert.equal(res.code, 503);
    }
    const res = fakeRes();
    assert.equal(requireTeam(req({ teamId: "7" }), res as any), 7);
    assert.equal(res.code, 200);
    assert.equal(teamIdOf(req({ teamId: 12 })), 12);
});

test("roles: owner > admin > member, and anything else is no role", () => {
    const matrix: [string, string, boolean][] = [
        ["owner", "owner", true], ["owner", "admin", true], ["owner", "member", true],
        ["admin", "owner", false], ["admin", "admin", true], ["admin", "member", true],
        ["member", "owner", false], ["member", "admin", false], ["member", "member", true],
        ["superuser", "member", false], ["", "member", false],
    ];
    for (const [role, minimum, expected] of matrix) {
        assert.equal(hasRole(req({ teamRole: role }), minimum as any), expected, `${role} as ${minimum}`);
    }
    assert.equal(roleOf(req({ teamRole: "ADMIN" })), null);

    const res = fakeRes();
    assert.equal(requireRole(req({ teamRole: "member" }), res as any, "admin"), false);
    assert.equal(res.code, 403);
    const owner = fakeRes();
    requireRole(req({ teamRole: "admin" }), owner as any, "owner");
    assert.match(String((owner.body as any).error), /owner/);
});

test("a row stamped with a team belongs to that team, and two teams are never the same", async () => {
    assert.equal(await teamIdOfRow({ team_id: 4, user_id: 99 }), 4);
    assert.equal(await sameTeam({ team_id: 4, user_id: 1 }, { team_id: 4, user_id: 2 }), true);
    assert.equal(await sameTeam({ team_id: 4, user_id: 1 }, { team_id: 5, user_id: 1 }), false);
});

// ---------------------------------------------------------------- every route with an id is scoped
//
// Reads app/routes, app/controllers and app/services. A route whose path has a
// parameter (/api/sites/:id) must, in its handler or in a function it calls,
// check the caller's team (requireTeam, teamIdOf, sameTeam, TeamService.contextFor...)
// or that the row is the caller's own (row.user_id !== req.user.userId).
// A new route that forgets would let one team read another's data by id: this
// test then fails and names it. Routes public on purpose are listed below.

const PUBLIC_ON_PURPOSE: Record<string, string> = {
    "POST /api/webhooks/sites/:id": "the Git host's push webhook, checked against the site's HMAC secret",
    "POST /api/webhooks/previews/:id": "the Git host's pull request webhook, checked against the site's preview HMAC secret",
    "GET /api/avatars/:userId/:hash": "an avatar, only served for its unguessable content hash",
};

const APP = path.join(import.meta.dirname, "..", "app");
const tsFiles = (dir: string) =>
    fs.readdirSync(path.join(APP, dir)).filter((f) => f.endsWith(".ts")).map((f) => path.join(APP, dir, f));

const SCOPE_CHECKS = [
    /(^|[^.\w])(requireTeam|teamIdOf|teamIdOfRow|sameTeam|requireFluxAdmin|isFluxAdmin)\(/,
    /TeamService\.contextFor\(/,
    /Number\(req\.user[!?]?\.userId\)\s*[!=]==|[!=]==\s*Number\(req\.user[!?]?\.userId\)/,
];

function functionBodies(): Map<string, string> {
    const bodies = new Map<string, string>();
    for (const file of [...tsFiles("routes"), ...tsFiles("controllers"), ...tsFiles("services")]) {
        const src = fs.readFileSync(file, "utf8");
        const re = /^\s*(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*\(|^\s*(?:const|let)\s+(\w+)\s*=\s*(?:async\s*)?\([^)\n]*\)\s*(?::[^=\n]+)?=>|^    (?:static\s+)?(?:async\s+)?(\w+)\s*\([^)\n]*\)\s*(?::[^{\n]+)?\{/gm;
        const starts = [...src.matchAll(re)].map((m) => ({ name: m[1] || m[2] || m[3], at: m.index! }));
        starts.forEach((s, i) => {
            if (["if", "for", "while", "switch", "catch", "constructor"].includes(s.name)) return;
            bodies.set(s.name, (bodies.get(s.name) ?? "") + src.slice(s.at, starts[i + 1]?.at ?? src.length));
        });
    }
    return bodies;
}

test("every API route with an id checks the caller's team (or ownership)", () => {
    const bodies = functionBodies();
    const calls = (body: string, name: string) => new RegExp(`(^|[^.\\w])${name}\\(`).test(body);
    const scoped = new Set<string>();
    const direct = (body: string) => SCOPE_CHECKS.some((re) => re.test(body));
    for (let pass = 0; pass < 5; pass++) {
        for (const [name, body] of bodies) {
            if (!scoped.has(name) && (direct(body) || [...scoped].some((h) => calls(body, h)))) scoped.add(name);
        }
    }
    const isScoped = (body: string) =>
        direct(body) ||
        [...scoped].some((h) => calls(body, h)) ||
        [...body.matchAll(/\w+\.(\w+)\(\s*req\b/g)].some((m) => scoped.has(m[1]));

    let checked = 0;
    const unscoped: string[] = [];
    for (const file of tsFiles("routes")) {
        const src = fs.readFileSync(file, "utf8");
        const regs = [...src.matchAll(/router\.(get|post|put|patch|delete)\(\s*["'`]([^"'`]+)["'`]/g)];
        regs.forEach((m, i) => {
            if (!m[2].includes(":")) return;
            const key = `${m[1].toUpperCase()} ${m[2]}`;
            if (PUBLIC_ON_PURPOSE[key]) return;
            checked++;
            if (!isScoped(src.slice(m.index!, regs[i + 1]?.index ?? src.length))) unscoped.push(`${path.basename(file)}: ${key}`);
        });
    }
    assert.ok(checked > 100, `only ${checked} routes found: the scan is broken`);
    assert.deepEqual(unscoped, [], "routes with no team or ownership check");
});
