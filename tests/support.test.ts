import { test } from "node:test";
import assert from "node:assert/strict";
import { contextRows, readSupportInput, supportAddress, supportReference, supportText } from "../app/services/Support.js";

const good = { topic: "sites", subject: "  Deploy   fails ", message: "npm run build exits with code 1 on every deploy.", from: "/servers/site-deploy?id=4" };

test("a signed-in request: trimmed, ids kept, no name or email needed", () => {
    const read = readSupportInput({ ...good, server_id: "3", site_id: 9 }, false);
    assert.ok("input" in read);
    assert.equal(read.input.subject, "Deploy fails");
    assert.equal(read.input.serverId, 3);
    assert.equal(read.input.siteId, 9);
    assert.equal(read.input.from, "/servers/site-deploy?id=4");
    assert.equal(read.input.trap, false);
});

test("a guest needs a name and an email, and never attaches a server or site", () => {
    const missing = readSupportInput(good, true);
    assert.ok("errors" in missing);
    assert.deepEqual(Object.keys(missing.errors).sort(), ["email", "name"]);

    const read = readSupportInput({ ...good, name: "Ada\r\nBcc: x@evil.test", email: " Ada@Example.COM ", server_id: 3 }, true);
    assert.ok("input" in read);
    assert.equal(read.input.email, "ada@example.com");
    assert.equal(read.input.name, "Ada Bcc: x@evil.test", "line breaks can't reach a mail header");
    assert.equal(read.input.serverId, null);
});

test("topic, subject and message are checked", () => {
    const read = readSupportInput({ topic: "nope", subject: "x", message: "too short" }, false);
    assert.ok("errors" in read);
    assert.deepEqual(Object.keys(read.errors).sort(), ["message", "subject", "topic"]);
    const long = readSupportInput({ ...good, message: "x".repeat(5001) }, false);
    assert.ok("errors" in long && long.errors.message);
});

test("only a path on this site is kept as the page it came from", () => {
    for (const from of ["https://evil.test/x", "//evil.test", "/\\evil.test", "javascript:alert(1)"]) {
        const read = readSupportInput({ ...good, from }, false);
        assert.ok("input" in read);
        assert.equal(read.input.from, "", from);
    }
});

test("the hidden field marks a bot", () => {
    const read = readSupportInput({ ...good, website: "http://spam.test" }, false);
    assert.ok("input" in read && read.input.trap);
});

test("the support address: SUPPORT_EMAIL, else the first admin, else none", () => {
    assert.equal(supportAddress({ SUPPORT_EMAIL: "help@flux.test", FLUX_ADMIN_EMAILS: "a@flux.test" }), "help@flux.test");
    assert.equal(supportAddress({ FLUX_ADMIN_EMAILS: " , a@flux.test,b@flux.test" }), "a@flux.test");
    assert.equal(supportAddress({ SUPPORT_EMAIL: "not-an-email" }), null);
});

test("references look like FX-XXXXXX and the email lists the context", () => {
    const reference = supportReference();
    assert.match(reference, /^FX-[2-9A-HJ-NP-Z]{6}$/);
    const read = readSupportInput(good, false);
    assert.ok("input" in read);
    const ctx = {
        reference,
        sender: { name: "Ada", email: "ada@example.com", userId: 7, verified: false },
        team: { id: 2, name: "Acme", role: "owner" },
        site: { id: 9, domain: "acme.test", type: "tylix-rust", status: "ready" },
        from: "/sites",
        userAgent: "Mozilla/5.0",
        sentAt: "2026-12-17T12:00:00.000Z",
    };
    const labels = contextRows(ctx).map((r) => r.label);
    assert.deepEqual(labels, ["Reference", "From", "Team", "Site", "Page", "Browser", "Sent"]);
    assert.match(contextRows(ctx)[1].value, /user #7, email not verified/);
    assert.match(supportText(read.input, ctx), /^Sites and deployments: Deploy fails\n\nnpm run build/);
});
