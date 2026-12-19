import { test } from "node:test";
import assert from "node:assert/strict";
import {
    backupText, deployReason, deployText, discordBody, duration, failureOf, missedRun, missedText, nextHealth, parseReport, slackBody, sslStage, sslText,
    webhookProblem, HEALTHY, type Health,
} from "../app/services/AlertRules.js";
import { lastRuns, nextRuns } from "../app/services/CronSchedule.js";
import { connectionError, isHostKeyError, isoTime } from "../app/services/ServerConnection.js";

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
        "@clock 1797760800 +0300 1797000000", "@cron down", "@installed 1", "@newest 1 1797000000", "@newest 2 1797760000",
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
    assert.deepEqual(r.backups.get(1), {
        busy: false, run: { started: "2026-12-19 02:00:00", outcome: "ok", problems: [] },
        installed: true, lastSeen: Date.UTC(2026, 11, 18, 23, 0, 1),
    });
    assert.deepEqual([r.now, r.offset, r.bootedAt, r.cronUp], [1797760800_000, 180, 1797000000_000, false]);
    assert.deepEqual([r.backups.get(2)?.installed, r.backups.get(2)?.lastSeen], [false, 1797760000_000]);
    assert.equal(r.backups.get(4)?.lastSeen, 0);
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

test("the latest cron runs mirror the next ones", () => {
    const at = (...a: [number, number, number, number, number]) => Date.UTC(...a);
    assert.deepEqual(lastRuns("0 2 * * *", NOW), [at(2026, 11, 19, 2, 0), at(2026, 11, 18, 2, 0)]);
    // 02:00 in Nairobi is 23:00 UTC the day before.
    assert.deepEqual(lastRuns("0 2 * * *", NOW, 180), [at(2026, 11, 18, 23, 0), at(2026, 11, 17, 23, 0)]);
    assert.deepEqual(lastRuns("0 3 * * 1-5", at(2026, 11, 21, 4, 0)), [at(2026, 11, 21, 3, 0), at(2026, 11, 18, 3, 0)]);
    assert.deepEqual(lastRuns("0 2 * * *", at(2026, 11, 19, 2, 0), 0, 1), [at(2026, 11, 19, 2, 0)]);
    assert.deepEqual(lastRuns("0 0 31 2 *", NOW), []);
    for (const schedule of ["*/7 1,13 * * *", "@hourly", "@weekly", "@monthly", "@yearly", "5 4 1 * 1", "0 0 29 2 *"]) {
        for (const offset of [0, 180, -570]) {
            const [last] = lastRuns(schedule, NOW, offset);
            assert.equal(nextRuns(schedule, last - 60_000, offset, 1)[0], last, schedule);
            assert.ok(nextRuns(schedule, last, offset, 1)[0] > NOW, schedule);
        }
    }
});

test("a backup is missed 90 minutes after it was due, and not before", () => {
    const MIN = 60_000, HOUR = 3_600_000;
    const two = Date.UTC(2026, 11, 19, 2);
    const daily = (seen: number, now: number, offset = 0) => missedRun("0 2 * * *", seen, now, offset);
    assert.equal(daily(two - DAY, two + 80 * MIN), null);
    assert.equal(daily(two - DAY, two + 95 * MIN), two);
    assert.equal(daily(two + MIN, two + 10 * HOUR), null);
    assert.equal(daily(two - 3 * DAY, two + HOUR), two - DAY); // still yesterday's, today's isn't late yet
    // Made this morning: nothing was due yet.
    assert.equal(daily(two + 6 * HOUR, two + 20 * HOUR), null);
    // Cron still runs in the timezone from before it was changed: daily, 5 hours off.
    for (let h = 0; h < 24; h++) assert.equal(daily(two + (h >= 5 ? 5 : -19) * HOUR, two + h * HOUR), null, `+${h}h`);
    // A clock change moves every time by an hour, once.
    for (const shift of [HOUR, -HOUR]) for (let h = 0; h < 24; h += 0.5) assert.equal(daily(two + shift, two + h * HOUR), null);
    // Weekdays only: quiet on Sunday, noticed on Monday.
    const friday = Date.UTC(2026, 11, 18, 2);
    assert.equal(missedRun("0 2 * * 1-5", friday, friday + 2.5 * DAY, 0), null);
    assert.equal(missedRun("0 2 * * 1-5", friday, friday + 3 * DAY + 2 * HOUR, 0), friday + 3 * DAY);
    assert.equal(missedRun("@hourly", two, two + HOUR, 0), null);
    assert.equal(missedRun("@hourly", two, two + 4 * HOUR, 0), two + 2 * HOUR); // one late run is forgiven
    assert.equal(missedRun("0 0 31 2 *", 0, two, 0), null);
});

test("a missed backup's alert says why", () => {
    const due = Date.UTC(2026, 11, 18, 23);
    const b = { name: "Nightly", server: "web", due, lastSeen: due - DAY, offset: 180, hasRun: true };
    const ok = { installed: true, cronUp: true, bootedAt: due - 9 * DAY };
    const text = missedText(b, ok);
    assert.equal(text.title, "Backup didn't run: Nightly");
    assert.match(text.message, /at 2026-12-19 02:00 \(server time\) on web.*last ran at 2026-12-18 02:00\.\nThe schedule and cron both look fine/);
    assert.match(missedText(b, { ...ok, cronUp: false }).message, /Cron, which starts backups, isn't running/);
    assert.match(missedText(b, { ...ok, installed: false, cronUp: false }).message, /no longer on the server/);
    assert.match(missedText(b, { ...ok, bootedAt: due + 1 }).message, /was off or restarting/);
    assert.match(missedText({ ...b, hasRun: false }, ok).message, /It has never run\./);
});

test("a server is down after 3 failures in a row over 5 minutes, and back once", () => {
    const MIN = 60_000;
    const run = (checks: [number, boolean][], from: Health = HEALTHY) => {
        let health = from;
        const seen: string[] = [];
        for (const [minute, ok] of checks) {
            const r = nextHealth(health, ok, NOW + minute * MIN);
            health = r.health;
            if (r.down && !health.alerted) { seen.push(`down@${minute}`); health.alerted = true; }
            if (r.back) seen.push(`back@${minute}`);
        }
        return { seen, health };
    };
    const steady = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => [a + i, false] as [number, boolean]);
    assert.deepEqual(run([...steady(0, 12), [13, true], [18, true]]).seen, ["down@5", "back@13"]);
    assert.deepEqual(run([...steady(0, 3), [4, true]]).seen, []); // a reboot
    assert.deepEqual(run([[0, false], [1, true], [2, false], [3, true], [4, false], [8, false]]).seen, []); // flapping
    assert.deepEqual(run([[0, false], [10, false]]).seen, []); // long enough, too few
    // Flux was off in between: the count starts over, unless the team already knows.
    assert.equal(run([[0, false], [1, false], [60, false]]).health.failures, 1);
    assert.deepEqual(run([[60, false], [61, true]], { downSince: NOW, failedAt: NOW, failures: 5, alerted: true }).seen, ["back@61"]);
});

test("why a login failed", () => {
    assert.equal(failureOf("ssh: connect to host 10.0.0.1 port 22: Connection timed out", false), "network");
    assert.equal(failureOf("ssh: connect to host 10.0.0.1 port 22: Connection refused", false), "network");
    assert.equal(failureOf("", false), "network");
    assert.equal(failureOf("root@10.0.0.1: Permission denied (publickey).", false), "login");
    assert.equal(failureOf("WARNING: Your password has expired.", false), "login");
    assert.equal(failureOf("Host key verification failed.", true), "hostkey");
    assert.deepEqual([20_000, 23 * 60_000, 90 * 60_000, 49 * 3_600_000, 72 * 3_600_000].map(duration), [
        "1 minute", "23 minutes", "1 hour 30 minutes", "2 days 1 hour", "3 days",
    ]);
});

test("the saved connection error says why, and tells a changed host key apart", () => {
    const result = (code: number, stderr: string, hostKeyMismatch = false) => ({ code, stdout: "", stderr, hostKeyMismatch });
    assert.equal(connectionError(result(0, "Warning: Permanently added 'x' (ED25519) to the list of known hosts.")), "");
    assert.equal(
        connectionError(result(255, "Warning: Permanently added 'x'\nssh: connect to host 10.0.0.1 port 22: Connection refused\r\n")),
        "Couldn't reach the server over SSH. ssh: connect to host 10.0.0.1 port 22: Connection refused",
    );
    assert.equal(connectionError(result(255, "")), "Couldn't reach the server over SSH. It didn't answer in time.");
    assert.equal(connectionError(result(1, "This account is currently not available.")), "This account is currently not available.");
    assert.equal(connectionError(result(255, "x".repeat(900))).length, 300);
    assert.equal(isHostKeyError(connectionError(result(255, "@@@@\nREMOTE HOST IDENTIFICATION HAS CHANGED!\n@@@@", true))), true);
    for (const other of ["", null, undefined, connectionError(result(255, "Permission denied (publickey)."))]) assert.equal(isHostKeyError(other), false);
    assert.equal(isoTime("2026-12-19 17:36:44"), "2026-12-19T17:36:44.000Z");
    assert.deepEqual([isoTime("2026-12-19T17:36:44.123Z"), isoTime(""), isoTime(null)], ["2026-12-19T17:36:44.123Z", "", ""]);
});
