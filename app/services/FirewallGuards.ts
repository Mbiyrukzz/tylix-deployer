/**
 * The firewall's lockout guards, as pure functions (the routes in firewall.ts
 * call these; tests/firewallGuards.test.ts covers them). Each returns the
 * error to show, or null when the change is safe.
 *
 *   - A deny from "any" over the SSH port is refused.
 *   - Removing the last ready allow rule that covers the SSH port is refused,
 *     and so is editing it into one that no longer covers it.
 */

import { parsePort } from "../validators/FirewallRuleValidator.js";

export interface GuardRule {
    id?: number;
    type: string;
    source: string;
    protocol: string;
    port: string | number;
    status?: string;
}

/** True when a TCP rule's port or range includes `port`. */
export function coversPort(rule: { protocol: string; port: string | number }, port: number): boolean {
    if (rule.protocol !== "tcp") return false;
    const range = parsePort(String(rule.port));
    return Boolean(range && port >= range.from && port <= range.to);
}

/** Same type, source, protocol and port (the name doesn't count). */
export function sameSpec(a: GuardRule, b: GuardRule): boolean {
    return a.type === b.type && a.source === b.source && a.protocol === b.protocol && String(a.port) === String(b.port);
}

function blocksSsh(input: GuardRule, sshPort: number): string | null {
    if (input.type === "deny" && input.source === "any" && coversPort(input, sshPort)) {
        return `That rule would block SSH (port ${sshPort}) and lock the deployer out of this server.`;
    }
    return null;
}

const allowsSsh = (r: GuardRule, sshPort: number) => r.type === "allow" && r.status === "ready" && coversPort(r, sshPort);

/** Adding `input` to a server whose SSH port is `sshPort`. */
export function addLockout(input: GuardRule, sshPort: number): string | null {
    return blocksSsh(input, sshPort);
}

/** Changing `rule` into `input`; `others` are the server's other rules. */
export function editLockout(rule: GuardRule, input: GuardRule, others: GuardRule[], sshPort: number): string | null {
    const blocked = blocksSsh(input, sshPort);
    if (blocked) return blocked;

    // Editing away the last allow rule for SSH is the same as deleting it.
    const oldCoversSsh = rule.type === "allow" && coversPort(rule, sshPort);
    const newCoversSsh = input.type === "allow" && coversPort(input, sshPort);
    if (oldCoversSsh && !newCoversSsh && !others.some((r) => allowsSsh(r, sshPort))) {
        return `This is the only rule allowing SSH (port ${sshPort}). Changing it would lock the deployer out.`;
    }
    return null;
}

/** Removing `rule`; `all` are the server's rules (including it). */
export function removeLockout(rule: GuardRule, all: GuardRule[], sshPort: number): string | null {
    if (rule.type === "allow" && coversPort(rule, sshPort)) {
        const others = all.filter((r) => r.id !== rule.id && allowsSsh(r, sshPort));
        if (others.length === 0) {
            return `This is the only rule allowing SSH (port ${sshPort}). Removing it would lock the deployer out.`;
        }
    }
    return null;
}
