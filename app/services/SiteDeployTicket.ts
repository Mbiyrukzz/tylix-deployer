/**
 * Short-lived ticket that lets a browser open a site's live channel:
 * "sitedeploy" (SiteDeployChannel) or "sitecopies" (SiteCopiesChannel).
 * Sealed with CryptoService, so it can't be read or forged without the app
 * key. It only says who is asking, for which site and which channel: the
 * channel re-reads the user's team and role itself.
 */

import { CryptoService } from "./CryptoService.js";

export interface SiteDeployTicketPayload {
    u: number; // user id
    s: number; // site id
}

export type SiteChannelKind = "sitedeploy" | "sitecopies";

const TTL_MS = 60_000;

export function signSiteDeployTicket(userId: number, siteId: number, kind: SiteChannelKind = "sitedeploy"): string {
    return CryptoService.encrypt(JSON.stringify({ k: kind, u: userId, s: siteId, exp: Date.now() + TTL_MS }));
}

/** A ticket for another channel is refused, so one can't be replayed against the other. */
export function verifySiteDeployTicket(ticket: string, kind: SiteChannelKind = "sitedeploy"): SiteDeployTicketPayload | null {
    try {
        const data = JSON.parse(CryptoService.decrypt(ticket));
        if (data?.k !== kind || Number(data.exp) < Date.now()) return null;
        const u = Number(data.u);
        const s = Number(data.s);
        return Number.isInteger(u) && u > 0 && Number.isInteger(s) && s > 0 ? { u, s } : null;
    } catch {
        return null;
    }
}

/** The channel's URL next to TERMINAL_URL, or "" (the page then works it out itself). */
export function channelUrl(kind: SiteChannelKind): string {
    const base = process.env.TERMINAL_URL ?? "";
    return base ? base.replace(/\/terminal\/?$/, `/${kind}`) : "";
}
