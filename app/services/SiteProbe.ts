/**
 * Requests a website once, the way a visitor would, and says whether it works.
 *
 * It works when it answers with anything below 500. A redirect, a login page or
 * a 404 (an API without a front page) are all answers; 500 and up means the app
 * or nginx is broken. Redirects are not followed and the body isn't read.
 *
 * The domain is typed in by a user and the request comes from Flux's own
 * network, so it must not reach anything internal: the address is checked after
 * the DNS lookup, and the connection goes to exactly that address.
 */

import { lookup as dnsLookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

/** Why it doesn't work. "" when it does. */
export type SiteFailure = "" | "dns" | "private" | "certificate" | "timeout" | "refused" | "http";

export interface Probe {
    failure: SiteFailure;
    /** 0 when there was no answer. */
    status: number;
    ms: number;
}

const TIMEOUT_MS = 15_000;

const internal = new BlockList();
for (const [net, bits] of [
    ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24],
    ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) internal.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) {
    internal.addSubnet(net, bits, "ipv6");
}

/** Whether an address is on the public internet. */
export function isPublicAddress(address: string): boolean {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return isPublicAddress(mapped[1]);
    if (/^::ffff:/i.test(address)) return false;
    const family = isIP(address);
    return family !== 0 && !internal.check(address, family === 6 ? "ipv6" : "ipv4");
}

export class PrivateAddress extends Error {}

/** A DNS lookup that only returns public addresses, and fails when there are none. */
export const publicOnly: LookupFunction = (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }, (error, found) => {
        if (error) return callback(error, "", 4);
        const usable = found.filter((a) => isPublicAddress(a.address));
        if (usable.length === 0) return callback(new PrivateAddress("not a public address"), "", 4);
        if (options.all) return (callback as (e: null, a: typeof usable) => void)(null, usable);
        callback(null, usable[0].address, usable[0].family);
    });
};

function failureOf(error: Error & { code?: string }): SiteFailure {
    if (error instanceof PrivateAddress) return "private";
    const code = String(error.code ?? "");
    if (/^(ENOTFOUND|EAI_|ENODATA)/.test(code)) return "dns";
    if (/CERT|SELF_SIGNED|UNABLE_TO_|^ERR_(TLS|SSL)|^EPROTO/.test(code)) return "certificate";
    if (code === "ETIMEDOUT") return "timeout";
    return "refused";
}

/** `lookup` and `ca` are replaced in tests. Never throws. */
export function probeSite(url: string, opts: { lookup?: LookupFunction; timeoutMs?: number; ca?: string } = {}): Promise<Probe> {
    const started = performance.now();
    return new Promise((resolve) => {
        const end = (failure: SiteFailure, status = 0) => {
            clearTimeout(timer);
            request?.destroy();
            resolve({ failure, status, ms: Math.round(performance.now() - started) });
        };
        // For the whole request: a server that sends one byte at a time must not hold it up.
        const timer = setTimeout(() => end("timeout"), opts.timeoutMs ?? TIMEOUT_MS);
        let request: http.ClientRequest | undefined;
        try {
            const target = new URL(url);
            // A lookup isn't made for a bare address, so it couldn't be checked.
            if (isIP(target.hostname.replace(/^\[|\]$/g, ""))) return end("private");
            request = (target.protocol === "https:" ? https : http).get(target, {
                agent: false,
                lookup: opts.lookup ?? publicOnly,
                ca: opts.ca,
                headers: { "User-Agent": "TylixFlux-Monitor/1.0", Accept: "text/html,*/*", "Cache-Control": "no-cache" },
            });
            request.on("response", (r) => {
                const status = r.statusCode ?? 0;
                end(status >= 500 ? "http" : "", status);
            });
            request.on("error", (error) => end(failureOf(error)));
        } catch {
            end("refused");
        }
    });
}
