/**
 * Support requests (the /support page). Pure helpers: reading and checking
 * what the form sent, and the text of the email support receives. The
 * routes (app/routes/support.ts) do the sending and the rate limits.
 *
 * Where requests go: SUPPORT_EMAIL, else the first FLUX_ADMIN_EMAILS
 * address. With neither set, the page shows that support email isn't set
 * up and the API answers 503.
 */

import { randomBytes } from "node:crypto";

export const SUPPORT_TOPICS = [
    { id: "servers", label: "Servers and provisioning" },
    { id: "sites", label: "Sites and deployments" },
    { id: "billing", label: "Billing and plans" },
    { id: "account", label: "Account and security" },
    { id: "bug", label: "Something is broken" },
    { id: "feature", label: "Feature request" },
    { id: "other", label: "Something else" },
] as const;

export type SupportTopic = (typeof SUPPORT_TOPICS)[number]["id"];

export const SUBJECT_MAX = 150;
export const MESSAGE_MIN = 20;
export const MESSAGE_MAX = 5000;
export const NAME_MAX = 120;

export interface SupportInput {
    topic: SupportTopic;
    subject: string;
    message: string;
    serverId: number | null;
    siteId: number | null;
    /** The page the person came from (a path on this site), for context. */
    from: string;
    /** Guests only. */
    name: string;
    email: string;
    /** The hidden field bots fill in. A filled one is dropped silently. */
    trap: boolean;
}

export type FieldErrors = Record<string, string[]>;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function str(value: unknown): string {
    return typeof value === "string" ? value.trim() : "";
}

function id(value: unknown): number | null {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** Only a path on this site, so the email never carries an outside link. */
function localPath(value: unknown): string {
    const path = str(value).slice(0, 300);
    return path.startsWith("/") && !path.startsWith("//") && !path.includes("\\") ? path : "";
}

/** The form, read and checked. `guest`: name and email are required. */
export function readSupportInput(body: unknown, guest: boolean): { input: SupportInput } | { errors: FieldErrors } {
    const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    const errors: FieldErrors = {};
    const add = (field: string, message: string) => (errors[field] ??= []).push(message);

    const topic = str(b.topic);
    if (!SUPPORT_TOPICS.some((t) => t.id === topic)) add("topic", "Choose what your message is about.");

    const subject = str(b.subject).replace(/\s+/g, " ");
    if (subject.length < 3) add("subject", "Add a short subject.");
    else if (subject.length > SUBJECT_MAX) add("subject", `Keep the subject under ${SUBJECT_MAX} characters.`);

    const message = str(b.message).replace(/\r\n?/g, "\n");
    if (message.length < MESSAGE_MIN) add("message", `Tell us a little more (at least ${MESSAGE_MIN} characters).`);
    else if (message.length > MESSAGE_MAX) add("message", `Keep the message under ${MESSAGE_MAX} characters.`);

    const name = str(b.name).replace(/\s+/g, " ").slice(0, NAME_MAX);
    const email = str(b.email).toLowerCase();
    if (guest) {
        if (!name) add("name", "Enter your name.");
        if (!EMAIL.test(email) || email.length > 254) add("email", "Enter the email address we should answer.");
    }

    if (Object.keys(errors).length) return { errors };
    return {
        input: {
            topic: topic as SupportTopic,
            subject,
            message,
            serverId: guest ? null : id(b.server_id),
            siteId: guest ? null : id(b.site_id),
            from: localPath(b.from),
            name,
            email,
            trap: str(b.website) !== "",
        },
    };
}

/** Where support requests go, or null when it isn't set up. */
export function supportAddress(env: NodeJS.ProcessEnv = process.env): string | null {
    const direct = str(env.SUPPORT_EMAIL);
    if (EMAIL.test(direct)) return direct;
    const admin = str(env.FLUX_ADMIN_EMAILS).split(",").map((e) => e.trim()).find((e) => EMAIL.test(e));
    return admin ?? null;
}

/** A short reference both emails carry, so a reply can be matched: FX-7K2Q9M. */
export function supportReference(): string {
    const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
    const bytes = randomBytes(6);
    let out = "FX-";
    for (const byte of bytes) out += alphabet[byte % alphabet.length];
    return out;
}

export function topicLabel(topic: SupportTopic): string {
    return SUPPORT_TOPICS.find((t) => t.id === topic)?.label ?? topic;
}

/** Who sent it and what it is about, as label/value rows for the support email. */
export interface SupportContext {
    reference: string;
    sender: { name: string; email: string; userId: number | null; verified: boolean | null };
    team?: { id: number; name: string; role: string } | null;
    server?: { id: number; name: string; host: string; status: string } | null;
    site?: { id: number; domain: string; type: string; status: string } | null;
    from: string;
    userAgent: string;
    sentAt: string;
}

export function contextRows(ctx: SupportContext): { label: string; value: string }[] {
    const rows: { label: string; value: string }[] = [
        { label: "Reference", value: ctx.reference },
        {
            label: "From",
            value: ctx.sender.userId
                ? `${ctx.sender.name} <${ctx.sender.email}> (user #${ctx.sender.userId}${ctx.sender.verified === false ? ", email not verified" : ""})`
                : `${ctx.sender.name} <${ctx.sender.email}> (not signed in)`,
        },
    ];
    if (ctx.team) rows.push({ label: "Team", value: `${ctx.team.name} (#${ctx.team.id}, ${ctx.team.role})` });
    if (ctx.server) rows.push({ label: "Server", value: `${ctx.server.name} (#${ctx.server.id}, ${ctx.server.host}, ${ctx.server.status})` });
    if (ctx.site) rows.push({ label: "Site", value: `${ctx.site.domain} (#${ctx.site.id}, ${ctx.site.type}, ${ctx.site.status})` });
    if (ctx.from) rows.push({ label: "Page", value: ctx.from });
    if (ctx.userAgent) rows.push({ label: "Browser", value: ctx.userAgent.slice(0, 200) });
    rows.push({ label: "Sent", value: ctx.sentAt });
    return rows;
}

/** The plain-text body of the email support receives. */
export function supportText(input: SupportInput, ctx: SupportContext): string {
    const rows = contextRows(ctx).map((r) => `${r.label}: ${r.value}`).join("\n");
    return `${topicLabel(input.topic)}: ${input.subject}\n\n${input.message}\n\n---\n${rows}\n`;
}
