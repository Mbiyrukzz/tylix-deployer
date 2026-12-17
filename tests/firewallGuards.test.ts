import { test } from "node:test";
import assert from "node:assert/strict";
import { addLockout, coversPort, editLockout, removeLockout, sameSpec, type GuardRule } from "../app/services/FirewallGuards.js";

// The rules that keep the deployer from locking itself out of a server over SSH.
const SSH = 22;
const rule = (id: number, type: string, port: string, extra: Partial<GuardRule> = {}): GuardRule => ({
    id, type, source: "any", protocol: "tcp", port, status: "ready", ...extra,
});

test("coversPort: TCP ports and ranges only", () => {
    assert.equal(coversPort({ protocol: "tcp", port: "22" }, 22), true);
    assert.equal(coversPort({ protocol: "tcp", port: "20:30" }, 22), true);
    assert.equal(coversPort({ protocol: "tcp", port: "23:30" }, 22), false);
    assert.equal(coversPort({ protocol: "udp", port: "22" }, 22), false);
    assert.equal(coversPort({ protocol: "tcp", port: "abc" }, 22), false);
    assert.equal(coversPort({ protocol: "tcp", port: 2222 }, 2222), true);
});

test("adding a deny from anywhere over the SSH port is refused", () => {
    assert.match(String(addLockout(rule(0, "deny", "22"), SSH)), /block SSH \(port 22\)/);
    assert.match(String(addLockout(rule(0, "deny", "1:1024"), SSH)), /block SSH/);
    // Narrower denies and other ports are fine.
    assert.equal(addLockout(rule(0, "deny", "22", { source: "203.0.113.9" }), SSH), null);
    assert.equal(addLockout(rule(0, "deny", "22", { protocol: "udp" }), SSH), null);
    assert.equal(addLockout(rule(0, "deny", "3306"), SSH), null);
    assert.equal(addLockout(rule(0, "allow", "22"), SSH), null);
    // The server's own SSH port counts, not 22.
    assert.match(String(addLockout(rule(0, "deny", "2222"), 2222)), /port 2222/);
    assert.equal(addLockout(rule(0, "deny", "22"), 2222), null);
});

test("removing the last ready allow rule for SSH is refused", () => {
    const ssh = rule(1, "allow", "22");
    const web = rule(2, "allow", "80");
    assert.match(String(removeLockout(ssh, [ssh, web], SSH)), /only rule allowing SSH/);
    // Another allow covering SSH: fine.
    assert.equal(removeLockout(ssh, [ssh, web, rule(3, "allow", "20:25")], SSH), null);
    // ...but not if that one isn't applied yet.
    assert.match(String(removeLockout(ssh, [ssh, rule(3, "allow", "22", { status: "pending" })], SSH)), /only rule/);
    // Removing a rule that doesn't allow SSH never needs the check.
    assert.equal(removeLockout(web, [ssh, web], SSH), null);
});

test("editing the last SSH allow rule into one that no longer covers SSH is refused", () => {
    const ssh = rule(1, "allow", "22");
    const others = [rule(2, "allow", "80")];
    assert.match(String(editLockout(ssh, rule(1, "allow", "2222"), others, SSH)), /Changing it would lock/);
    assert.match(String(editLockout(ssh, rule(1, "deny", "22", { source: "198.51.100.0/24" }), others, SSH)), /Changing it/);
    // Still covering SSH, or another rule covers it: fine.
    assert.equal(editLockout(ssh, rule(1, "allow", "22:23"), others, SSH), null);
    assert.equal(editLockout(ssh, rule(1, "allow", "2222"), [...others, rule(3, "allow", "22")], SSH), null);
    // An edit can't turn any rule into a deny-all over SSH either.
    assert.match(String(editLockout(rule(2, "allow", "80"), rule(2, "deny", "22"), [ssh], SSH)), /block SSH/);
});

test("sameSpec ignores the name", () => {
    assert.equal(sameSpec({ ...rule(1, "allow", "22"), name: "a" } as any, { ...rule(9, "allow", "22"), name: "b" } as any), true);
    assert.equal(sameSpec(rule(1, "allow", "22"), rule(1, "allow", "23")), false);
});
