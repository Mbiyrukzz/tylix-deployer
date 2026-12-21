/**
 * A staging copy's (or preview's) environment next to the live site's, for
 * the copy's Staging page. Flux rewrites the database settings, the address
 * and, for Laravel, mail and Redis; everything else starts as the live
 * site's, including payment, mail and API keys that still reach the real
 * services. This shows what changed and points out what probably should.
 *
 * Values are shown masked when they are secrets (by key name, by looking
 * generated, or a password inside a URL): the start and end only, so two
 * values can still be told apart. Admins only (the route checks).
 */

import { isSecretKey, looksGenerated, parseEnv } from "./SecretMask.js";

export interface EnvDiffRow {
    key: string;
    state: "same" | "changed" | "only_live" | "only_copy";
    live: string;
    copy: string;
    /** Same as live and looks like an outside service (payments, mail, webhooks, cloud keys). */
    shared_service: boolean;
}

/** Keys for outside services a test copy usually shouldn't share with the live site. */
const SERVICE = /(STRIPE|PAYPAL|PADDLE|BRAINTREE|MOLLIE|SQUARE|PAYSTACK|FLUTTERWAVE|RAZORPAY|ADYEN|CHECKOUT|PAYMENT|TWILIO|VONAGE|NEXMO|SMS|SENDGRID|MAILGUN|POSTMARK|SES_|SPARKPOST|MAILCHIMP|RESEND|BREVO|MAIL_(HOST|USERNAME|PASSWORD)|SLACK|DISCORD|WEBHOOK|PUSHER|ABLY|ALGOLIA|MEILI|AWS_|S3_|R2_|DO_SPACES|GOOGLE|FIREBASE|OPENAI|ANTHROPIC|GITHUB|SHOPIFY|HUBSPOT|SALESFORCE|ZENDESK|INTERCOM|SEGMENT|MIXPANEL|ONESIGNAL|FCM|APNS|OAUTH|AUTH0|CLERK|SUPABASE)/i;

const URL_PASSWORD = /^([a-z][a-z0-9+.-]*:\/\/[^\s:@/]*:)([^\s@/]+)(@.*)$/i;

/** A value as the page may show it. */
export function maskValue(key: string, value: string): string {
    if (value === "") return "";
    const url = URL_PASSWORD.exec(value);
    if (url) return `${url[1]}***${url[3]}`;
    if (!isSecretKey(key) && !looksGenerated(value)) return value.length > 120 ? `${value.slice(0, 117)}…` : value;
    if (value.length < 10) return "••••••";
    return `${value.slice(0, 4)}…${value.slice(-2)} (${value.length} characters)`;
}

export function envDiff(liveText: string, copyText: string): { rows: EnvDiffRow[]; shared: string[] } {
    const live = new Map(parseEnv(liveText));
    const copy = new Map(parseEnv(copyText));
    const mailOff = /^(log|array)$/i.test(copy.get("MAIL_MAILER") ?? copy.get("MAIL_DRIVER") ?? "");
    const rows: EnvDiffRow[] = [];

    for (const key of new Set([...live.keys(), ...copy.keys()])) {
        const a = live.get(key);
        const b = copy.get(key);
        const state: EnvDiffRow["state"] = a === undefined ? "only_copy" : b === undefined ? "only_live" : a === b ? "same" : "changed";
        const service = state === "same" && (b ?? "") !== "" && SERVICE.test(key) && !(mailOff && /^MAIL_/i.test(key));
        rows.push({ key, state, live: maskValue(key, a ?? ""), copy: maskValue(key, b ?? ""), shared_service: service });
    }

    const order = (r: EnvDiffRow) => (r.shared_service ? 0 : r.state === "changed" ? 1 : r.state === "only_copy" ? 2 : r.state === "only_live" ? 3 : 4);
    rows.sort((x, y) => order(x) - order(y) || x.key.localeCompare(y.key));
    return { rows, shared: rows.filter((r) => r.shared_service).map((r) => r.key) };
}
