/**
 * "Does this address point at the server yet?" for the Staging and Previews
 * forms, before a copy is made or previews are turned on. Wrong DNS is the
 * usual reason a copy can't be opened or can't get a certificate.
 *
 * Asks public resolvers (Cloudflare, Google), not the machine's own: that is
 * the view visitors and Let's Encrypt get, without a local cache or a
 * split-horizon answer. Follows CNAMEs (resolve4 / resolve6 do). For a
 * wildcard base domain it asks for a made-up name under it, which only a
 * wildcard record answers.
 *
 * Only reads DNS: nothing is ever connected to, so the name being user input
 * is harmless (it is still checked against the domain pattern first).
 */

import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";
import { randomBytes } from "node:crypto";

export interface DnsVerdict {
    state: "ok" | "elsewhere" | "missing" | "unknown";
    name: string;
    addresses: string[];
    expected: string[];
    message: string;
}

const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function resolver(): Resolver {
    const r = new Resolver({ timeout: 2_500, tries: 2 });
    r.setServers(["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"]);
    return r;
}

async function addressesOf(r: Resolver, name: string): Promise<{ list: string[]; failed: boolean }> {
    const [v4, v6] = await Promise.allSettled([r.resolve4(name), r.resolve6(name)]);
    const list = [
        ...(v4.status === "fulfilled" ? v4.value : []),
        ...(v6.status === "fulfilled" ? v6.value : []),
    ];
    // ENOTFOUND / ENODATA mean "no record"; anything else (timeouts) means we don't know.
    const hardFail = [v4, v6].some((x) => x.status === "rejected" && !/ENOTFOUND|ENODATA/.test(String((x.reason as { code?: string })?.code)));
    return { list, failed: list.length === 0 && hardFail };
}

/** The verdict from what the name and the server resolve to. Pure, for tests. */
export function verdictOf(name: string, addresses: string[], expected: string[], unknown = false): DnsVerdict {
    const shown = name.startsWith("flux-check-") ? `*.${name.split(".").slice(1).join(".")}` : name;
    if (unknown) return { state: "unknown", name: shown, addresses, expected, message: `Couldn't look up ${shown} right now. Try again in a moment.` };
    if (addresses.length === 0) {
        return { state: "missing", name: shown, addresses, expected, message: `${shown} has no DNS record yet. Add an A record pointing at ${expected[0] || "the server"}.` };
    }
    const want = new Set(expected.map((x) => x.toLowerCase()));
    if (addresses.some((a) => want.has(a.toLowerCase()))) {
        return { state: "ok", name: shown, addresses, expected, message: `${shown} points at this server.` };
    }
    return {
        state: "elsewhere",
        name: shown,
        addresses,
        expected,
        message: `${shown} points at ${addresses.slice(0, 2).join(", ")}, not at this server (${expected[0] || "unknown"}). Change the record, or wait for the change to spread.`,
    };
}

/**
 * Checks `name` (or, with `wildcard`, any name under it) against the server's
 * host (an IP, or a name that resolves to it). Never throws.
 */
export async function checkDns(name: string, serverHost: string, wildcard = false): Promise<DnsVerdict> {
    const clean = name.trim().toLowerCase().replace(/^\*\./, "").replace(/\.$/, "");
    if (!DOMAIN.test(clean)) return { state: "unknown", name: clean, addresses: [], expected: [], message: "Enter a valid domain first." };
    const target = wildcard ? `flux-check-${randomBytes(4).toString("hex")}.${clean}` : clean;
    try {
        const r = resolver();
        const expected = isIP(serverHost) ? [serverHost] : (await addressesOf(r, serverHost)).list;
        const found = await addressesOf(r, target);
        return verdictOf(target, found.list, expected, found.failed);
    } catch {
        return verdictOf(target, [], [], true);
    }
}
