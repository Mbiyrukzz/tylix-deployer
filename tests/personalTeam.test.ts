import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { ConnectionManager } from "@tylix/orm";
import { Team } from "../app/models/Team.js";
import { TeamMember } from "../app/models/TeamMember.js";
import { User } from "../app/models/User.js";
import { BillingService } from "../app/services/BillingService.js";
import { TeamService } from "../app/services/TeamService.js";

// A new user's first page sends several requests at once, and each one needs the
// user's team. In-memory tables stand in for MySQL; SELECT ... FOR UPDATE takes a
// lock that is held until the transaction ends, like the real one.
let teams: any[];
let members: any[];
let trials: number[];
let user: any;

beforeEach(() => {
    teams = [];
    members = [];
    trials = [];
    user = { id: 7, name: "Amina", current_team_id: null };

    const tick = () => new Promise((r) => setImmediate(r)); // let racers interleave
    let lock: Promise<void> = Promise.resolve();
    let release = () => {};

    ConnectionManager.setAdapter({
        async transaction(fn: () => Promise<unknown>) {
            let mine = () => {};
            try {
                return await fn().finally(() => (mine = release));
            } finally {
                mine();
            }
        },
        async get(sql: string) {
            assert.match(sql, /FROM users .*FOR UPDATE/);
            const before = lock;
            let free = () => {};
            lock = new Promise((r) => (free = r));
            await before;
            release = free;
            return user && { ...user };
        },
    } as any);

    (User as any).find = async () => (await tick(), user && { ...user });
    (Team as any).find = async (id: number) => (await tick(), teams.find((t) => t.id === id) ?? null);
    (Team as any).create = async (v: any) => {
        await tick();
        const team = { id: teams.length + 1, ...v };
        teams.push(team);
        return team;
    };
    (TeamMember as any).query = () => ({
        where: (column: string, value: number) => ({
            get: async () => (await tick(), members.filter((m) => m[column] === value)),
        }),
    });
    (TeamMember as any).create = async (v: any) => {
        await tick();
        members.push({ id: members.length + 1, ...v });
    };
    (BillingService as any).startTrialFor = async (teamId: number) => void trials.push(teamId);
    (TeamService as any).adoptLegacyRows = async () => {};
});

test("a new user's simultaneous requests share one team and one trial", async () => {
    const got = await Promise.all(Array.from({ length: 10 }, () => TeamService.contextFor(7)));
    assert.equal(teams.length, 1);
    assert.equal(members.length, 1);
    assert.deepEqual(trials, [1]);
    assert.ok(got.every((c) => c?.team.id === 1 && c.role === "owner"));
    assert.equal(teams[0].name, "Amina's team");
});

test("a user who is in a team doesn't get another one", async () => {
    teams.push({ id: 1, name: "Acme", owner_id: 99 });
    members.push({ id: 1, team_id: 1, user_id: 7, role: "member" });
    const ctx = await TeamService.contextFor(7);
    assert.equal(ctx?.team.id, 1);
    assert.equal(ctx?.role, "member");
    assert.equal(teams.length, 1);
    assert.deepEqual(trials, []);
});

test("which team wins: the one they picked, then one they joined, then their own", async () => {
    teams.push({ id: 1, name: "Own", owner_id: 7 }, { id: 2, name: "Joined", owner_id: 99 });
    members.push({ id: 1, team_id: 1, user_id: 7, role: "owner" }, { id: 2, team_id: 2, user_id: 7, role: "admin" });
    assert.equal((await TeamService.contextFor(7))?.team.id, 2);
    user.current_team_id = 1;
    assert.equal((await TeamService.contextFor(7))?.team.id, 1);
    user.current_team_id = 5; // not a member of it
    assert.equal((await TeamService.contextFor(7))?.team.id, 2);
});

test("an account deleted in the meantime doesn't get a team", async () => {
    const stale = { ...user };
    user = null;
    await assert.rejects(TeamService.ensureTeam(stale), /no longer exists/);
    assert.equal(teams.length, 0);
});
