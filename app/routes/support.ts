/**
 * Support requests from the /support page (app/pages/Support.tyx).
 *
 * GET  /api/support         public: the topics, and whether support email is set up
 * POST /api/support         signed in: send a request from the account, with an
 *                           optional server or site of the caller's team attached
 * POST /api/support/guest   public: send a request with a name and email (for
 *                           people who can't sign in, or don't have an account)
 *
 * Each request is emailed to SUPPORT_EMAIL (else the first FLUX_ADMIN_EMAILS
 * address) with Reply-To set to the sender, and the sender gets a receipt
 * with the same reference. Limits: 5 an hour per account; guests 3 an hour
 * per IP address and per email address. A filled-in hidden field (bots)
 * answers like a success and sends nothing.
 */

import type { Router, TylixRequest, TylixResponse } from "@tylix/core";
import { createRateLimiter } from "@tylix/core";
import { User } from "../models/User.js";
import { Team } from "../models/Team.js";
import { Server } from "../models/Server.js";
import { Site } from "../models/Site.js";
import { SupportReceiptMail, SupportRequestMail } from "../mail/SupportMail.js";
import { currentImpersonator } from "../services/FluxAdmin.js";
import { roleOf, teamIdOf } from "../services/TeamScope.js";
import {
    MESSAGE_MAX,
    MESSAGE_MIN,
    SUBJECT_MAX,
    SUPPORT_TOPICS,
    readSupportInput,
    supportAddress,
    supportReference,
    type SupportContext,
    type SupportInput,
} from "../services/Support.js";

type Handler = Parameters<Router["post"]>[1];

const HOUR = 60 * 60 * 1000;
const userLimiter = createRateLimiter({ name: "support-user", max: 5, windowMs: HOUR, store: "shared" });
const guestIpLimiter = createRateLimiter({ name: "support-guest-ip", max: 3, windowMs: HOUR, store: "shared" });
const guestEmailLimiter = createRateLimiter({ name: "support-guest-email", max: 3, windowMs: HOUR, store: "shared" });

const APP_URL = process.env.APP_URL ?? "http://localhost:3000";

function mailConfig() {
    return {
        driver: (process.env.MAIL_DRIVER === "smtp" ? "smtp" : "log") as "log" | "smtp",
        from: process.env.MAIL_FROM || "noreply@example.com",
        host: process.env.MAIL_HOST || "",
        port: Number(process.env.MAIL_PORT) || 587,
        user: process.env.MAIL_USER || "",
        password: process.env.MAIL_PASSWORD || "",
        secure: process.env.MAIL_SECURE === "true",
    };
}

function clientIp(req: TylixRequest): string {
    return (req as unknown as { ip?: string }).ip ?? "unknown";
}

function tooMany(res: TylixResponse, retryAfterSeconds: number) {
    res.status(429);
    const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
    return res.json({ error: `You've sent several messages already. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}, or email us directly.` });
}

function notSetUp(res: TylixResponse) {
    res.status(503);
    return res.json({ error: "Support email isn't set up on this Flux yet. Please try again later." });
}

/** Emails the request and the receipt. Answers the response itself. */
async function deliver(res: TylixResponse, to: string, input: SupportInput, ctx: SupportContext) {
    try {
        await new SupportRequestMail(input, ctx).send(to, mailConfig());
    } catch (err) {
        console.error(`Support request ${ctx.reference} couldn't be sent:`, err instanceof Error ? err.message : err);
        res.status(502);
        return res.json({ error: `Your message couldn't be sent. Please try again, or email ${to} directly.` });
    }
    // The receipt is a courtesy: the request already went out.
    new SupportReceiptMail(input, ctx, APP_URL).send(ctx.sender.email, mailConfig()).catch((err: unknown) =>
        console.error(`Support receipt ${ctx.reference} couldn't be sent:`, err instanceof Error ? err.message : err),
    );
    return res.json({ reference: ctx.reference, email: ctx.sender.email });
}

function userAgentOf(req: TylixRequest): string {
    return String(req.headers?.["user-agent"] ?? "").replace(/\s+/g, " ").trim();
}

export async function routes(router: Router, { auth }: { auth: (handler: Handler) => Handler }) {
    router.get("/api/support", async (_req, res) => {
        const address = supportAddress();
        return res.json({
            configured: address !== null,
            email: address,
            topics: SUPPORT_TOPICS,
            limits: { subject: SUBJECT_MAX, messageMin: MESSAGE_MIN, messageMax: MESSAGE_MAX },
        });
    });

    router.post(
        "/api/support",
        auth(async (req, res) => {
            const to = supportAddress();
            if (!to) return notSetUp(res);

            // A Flux admin signed in as someone writes as themselves, not as the user.
            if (currentImpersonator()) {
                res.status(403);
                return res.json({ error: "You're signed in as this user. Contact support from your own account." });
            }

            const read = readSupportInput(req.body, false);
            if ("errors" in read) {
                res.status(422);
                return res.json({ errors: read.errors });
            }
            const { input } = read;

            const userId = Number(req.user?.userId);
            const limit = await userLimiter(String(userId));
            if (!limit.allowed) return tooMany(res, limit.retryAfterSeconds);
            if (input.trap) return res.json({ reference: supportReference(), email: "" });

            const user = (await User.find(userId)) as { id: number; name: string; email: string; email_verified_at: string | null } | null;
            if (!user) {
                res.status(404);
                return res.json({ error: "Account not found." });
            }

            // Only a server or site of the caller's current team is attached.
            const teamId = teamIdOf(req);
            const team = teamId ? ((await Team.find(teamId)) as { id: number; name: string } | null) : null;
            const server = input.serverId ? ((await Server.find(input.serverId)) as { id: number; team_id: number; name: string; host: string; status: string } | null) : null;
            const site = input.siteId ? ((await Site.find(input.siteId)) as { id: number; team_id: number; domain: string; type: string; status: string } | null) : null;

            const ctx: SupportContext = {
                reference: supportReference(),
                sender: { name: user.name, email: user.email, userId: user.id, verified: Boolean(user.email_verified_at) },
                team: team ? { id: team.id, name: team.name, role: roleOf(req) ?? "member" } : null,
                server: server && teamId && Number(server.team_id) === teamId ? { id: server.id, name: server.name, host: server.host, status: server.status } : null,
                site: site && teamId && Number(site.team_id) === teamId ? { id: site.id, domain: site.domain, type: site.type, status: site.status } : null,
                from: input.from,
                userAgent: userAgentOf(req),
                sentAt: new Date().toISOString(),
            };
            return deliver(res, to, input, ctx);
        }),
    );

    router.post("/api/support/guest", async (req, res) => {
        const to = supportAddress();
        if (!to) return notSetUp(res);

        const read = readSupportInput(req.body, true);
        if ("errors" in read) {
            res.status(422);
            return res.json({ errors: read.errors });
        }
        const { input } = read;

        const byIp = await guestIpLimiter(clientIp(req));
        if (!byIp.allowed) return tooMany(res, byIp.retryAfterSeconds);
        const byEmail = await guestEmailLimiter(input.email);
        if (!byEmail.allowed) return tooMany(res, byEmail.retryAfterSeconds);
        if (input.trap) return res.json({ reference: supportReference(), email: input.email });

        const ctx: SupportContext = {
            reference: supportReference(),
            sender: { name: input.name, email: input.email, userId: null, verified: null },
            from: input.from,
            userAgent: userAgentOf(req),
            sentAt: new Date().toISOString(),
        };
        return deliver(res, to, input, ctx);
    });
}
