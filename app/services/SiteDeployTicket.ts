/**
 * Short-lived ticket that lets a browser open the "sitedeploy" channel.
 * Sealed with CryptoService, so it can't be read or forged without the app key.
 * It only says who is asking and for which site: the channel re-reads the
 * user's team and role itself.
 */

import { CryptoService } from "./CryptoService.js";

export interface SiteDeployTicketPayload {
    u: number; // user id
    s: number; // site id
}

const TTL_MS = 60_000;

export function signSiteDeployTicket(userId: number, siteId: number): string {
    return CryptoService.encrypt(JSON.stringify({ k: "sitedeploy", u: userId, s: siteId, exp: Date.now() + TTL_MS }));
}

export function verifySiteDeployTicket(ticket: string): SiteDeployTicketPayload | null {
    try {
        const data = JSON.parse(CryptoService.decrypt(ticket));
        if (data?.k !== "sitedeploy" || Number(data.exp) < Date.now()) return null;
        const u = Number(data.u);
        const s = Number(data.s);
        return Number.isInteger(u) && u > 0 && Number.isInteger(s) && s > 0 ? { u, s } : null;
    } catch {
        return null;
    }
}
