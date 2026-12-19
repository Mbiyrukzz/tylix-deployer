import { test } from "node:test";
import assert from "node:assert/strict";
import { backupText, deployReason, deployText, discordBody, parseReport, slackBody, sslStage, sslText, webhookProblem } from "../app/services/AlertRules.js";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 19, 12);

test("only real Slack and Discord webhook addresses are accepted", () => {
    const slack = "https://hooks.slack.com/services/T0000/B0000/abcDEF123";
    const discord = "https://discord.com/api/webhooks/123456789012345678/" + "a".repeat(68);
    assert.equal(webhookProblem("slack", slack), "");
    assert.equal(webhookProblem("discord", discord), "");
    for (const bad of [
        "http://hooks.slack.com/services/T0000/B0000/abcDEF123", "https://hooks.slack.com.evil.test/services/T0000/B0000/x",
        "https://hooks.slack.com@127.0.0.1/services/T0000/B0000/abc", "http://169.254.169.254/latest/meta-data", "https://localhost/api/webhooks/1", discord,
        slack + "\n", slack + "?x=1",
    ]) assert.notEqual(webhookProblem("slack", bad), "", bad);
    assert.notEqual(webhookProblem("discord", slack), "");
    assert.notEqual(webhookProblem("discord", discord + "/../../users"), "");
});

test("a server's report: the latest run counts, in both log formats", () => {
    const r = parseReport([
        "@backup 1 idle",
        "[2026-12-18 02:00:00] Backup started.", "[2026-12-18 02:00:01] shop: FAILED to dump", "[2026-12-18 02:00:01] Backup finished with errors.",
        "[2026-12-19 02:00:00] Backup started.", "[2026-12-19 02:00:01] shop: dumped (1M)", "[2026-12-19 02:00:01] Backup finished.",
        "@backup 2 idle",
        "[2026-12-19 02:00:00] Backup started.", "[2026-12-19 02:00:01] blog (postgres): FAILED to dump",
        "[2026-12-19 02:00:02]   Dropbox: upload failed: HTTP 500", "[2026-12-19 02:00:02] Backup finished with errors.",
        "@backup 3 busy",
        "[2026-12-19 02:00:00] Backup started.", "[2026-12-19 02:05:00] Another run is still in progress; skipping.",
        "@backup 4 idle",
        "@cert 9 1797760800",
        "",
    ].join("\n"));
    assert.deepEqual(r.backups.get(1), { busy: false, run: { started: "2026-12-19 02:00:00", outcome: "ok", problems: [] } });
    assert.deepEqual(r.backups.get(2)?.run, {
        started: "2026-12-19 02:00:00", outcome: "failed", problems: ["blog (postgres): FAILED to dump", "Dropbox: upload failed: HTTP 500"],
    });
    assert.equal(r.backups.get(3)?.busy, true);
    assert.equal(r.backups.get(3)?.run?.outcome, "unfinished");
    assert.equal(r.backups.get(4)?.run, null);
    assert.equal(r.certs.get(9), 1797760800_000);
});

test("certificates: 14 days, 3 days, expired, and nothing before that", () => {
    assert.equal(sslStage(NOW + 30 * DAY, NOW), null);
    assert.equal(sslStage(NOW + 14 * DAY + 1, NOW), null);
    assert.equal(sslStage(NOW + 14 * DAY, NOW), 14);
    assert.equal(sslStage(NOW + 3 * DAY, NOW), 3);
    assert.equal(sslStage(NOW, NOW), 0);
    assert.equal(sslText("a.test", "custom", NOW + DAY, NOW).title, "SSL certificate expires in 1 day: a.test");
    assert.match(sslText("a.test", "letsencrypt", NOW + 10 * DAY, NOW).message, /29 December 2026.*renewal is probably failing/);
    assert.match(sslText("a.test", "custom", NOW - DAY, NOW).title, /expired: a\.test/);
});

test("messages carry the reason and stay short", () => {
    assert.equal(deployReason("==> Build\nFAILED: first\nmore\nFAILED: npm run build exited\nThe previous version kept serving.\n"), "npm run build exited");
    assert.equal(deployReason("no reason"), "");
    const d = deployText({ domain: "a.test", server: "web", branch: "main", commit: "abcdef1234", commitMessage: "fix\n\nlong", reason: "boom" });
    assert.deepEqual(d, { title: "Deploy failed: a.test", message: "On web, branch main, commit abcdef1 (fix).\nboom" });
    const many = backupText("Nightly", "web", { started: "t", outcome: "failed", problems: Array.from({ length: 8 }, (_, i) => `p${i}`) });
    assert.match(many.message, /p4\n\.\.\.and 3 more\.$/);
});

test("log output can't ping a channel or forge a link", () => {
    const a = { title: "Deploy failed: a_b.test", message: "<!channel> <https://evil.test|click> @everyone **x**", url: "https://flux.test/x" };
    const slack = slackBody(a).text;
    assert.ok(!slack.includes("<!channel>") && !slack.includes("<https://evil"));
    assert.ok(slack.includes("<https://flux.test/x|Open in Tylix Flux>"));
    const discord = discordBody(a);
    assert.deepEqual(discord.allowed_mentions, { parse: [] });
    assert.ok(discord.embeds[0].description.includes("\\*\\*x\\*\\*"));
});
