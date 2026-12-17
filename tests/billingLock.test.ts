import { test } from "node:test";
import assert from "node:assert/strict";
import { isLockedWrite, withBillingLock } from "../app/services/BillingLock.js";

// What a lapsed team can still do. Everything else that writes is locked (fails closed).
test("writes are locked, reads and the exempt paths are not", () => {
    const locked: [string, string][] = [
        ["POST", "/api/servers"], ["PUT", "/api/sites/3"], ["PATCH", "/api/sites/3/env"], ["DELETE", "/api/sites/3"],
        ["POST", "/api/sites/3/deploy"], ["POST", "/api/support"], ["post", "/api/servers/1/firewall"],
        ["POST", "/api/billingx"], ["POST", "/api/team/invitations"], ["POST", "/api/team/invitations/9/resend"],
        ["POST", "/api/servers/1/stats-ticket/x"],
    ];
    const open: [string, string][] = [
        ["GET", "/api/servers"], ["HEAD", "/api/sites"], ["OPTIONS", "/api/sites"],
        ["POST", "/api/billing/checkout"], ["POST", "/api/billing"], ["POST", "/api/webhooks/paystack"],
        ["POST", "/api/auth/logout"], ["PUT", "/api/account/password"], ["POST", "/api/servers/4/stats-ticket"],
        ["POST", "/api/team/invitations/accept"], ["POST", "/api/team/invitations/preview"], ["POST", "/api/team/leave"],
        ["POST", "/api/billing/verify?ref=abc"],
    ];
    for (const [m, p] of locked) assert.equal(isLockedWrite(m, p), true, `${m} ${p} should be locked`);
    for (const [m, p] of open) assert.equal(isLockedWrite(m, p), false, `${m} ${p} should stay open`);
});

test("a read or an exempt write never asks for the team's billing state", async () => {
    let called = 0;
    const auth = (h: any) => h;
    const guarded = withBillingLock(auth)(async () => {
        called++;
        return "ran";
    });
    // No team on the request: a read passes, and so does an exempt write, without touching billing.
    assert.equal(await (guarded as any)({ method: "GET", path: "/api/sites", user: { teamId: 1 } }, {}), "ran");
    assert.equal(await (guarded as any)({ method: "POST", path: "/api/billing/checkout", user: { teamId: 1 } }, {}), "ran");
    // A write with no team loaded reaches the route, whose requireTeam() answers 503.
    assert.equal(await (guarded as any)({ method: "POST", path: "/api/sites", user: {} }, {}), "ran");
    assert.equal(called, 3);
});
