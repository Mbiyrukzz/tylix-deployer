/**
 * S3-compatible storage for offsite backup copies: Amazon S3, Cloudflare R2,
 * Backblaze B2, DigitalOcean Spaces, Wasabi, or anything else that speaks S3
 * (MinIO, Hetzner, Scaleway...).
 *
 * The uploads themselves happen on the server, from the backup script
 * (BackupScript.ts signs them in bash). Flux only:
 *   - turns what was typed into an address (s3Target), with a preset per provider
 *   - checks the keys once, when the connection is made (checkS3): it writes a
 *     small file, lists the folder and deletes the file, which is everything
 *     the script will do. A wrong region on AWS is corrected on the way.
 *
 * The endpoint is typed in by a user and the check runs from Flux's own network,
 * so it must not reach anything internal: https only, no bare addresses, and the
 * connection goes to an address that was checked after the DNS lookup.
 */

import { createHash, createHmac, randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { PrivateAddress, publicOnly } from "./SiteProbe.js";

export const S3_PROVIDERS = ["aws", "r2", "b2", "spaces", "wasabi", "other"] as const;
export type S3Provider = (typeof S3_PROVIDERS)[number];

export const PROVIDER_NAMES: Record<S3Provider, string> = {
    aws: "Amazon S3",
    r2: "Cloudflare R2",
    b2: "Backblaze B2",
    spaces: "DigitalOcean Spaces",
    wasabi: "Wasabi",
    other: "S3",
};

/** Where objects go. Saved as JSON on the storage row (backup_storages.settings). */
export interface S3Target {
    provider: S3Provider;
    /** host, or host:port. */
    host: string;
    region: string;
    bucket: string;
    /** "bucket.host/key" (AWS) or "host/bucket/key" (everyone else, and AWS buckets with dots). */
    pathStyle: boolean;
    /** The folder for all of the team's backups. Each server gets a folder inside it. */
    folder: string;
}

const HOST = /^(?=.{1,253}(:|$))([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(:\d{1,5})?$/;
const REGION = /^[a-z0-9][a-z0-9-]{0,31}$/;
// AWS's rules for new buckets; the others also allow capitals and _ (path style only).
const AWS_BUCKET = /^(?!xn--)(?!.*\.\.)[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const BUCKET = /^[A-Za-z0-9][A-Za-z0-9._-]{1,62}$/;
/** What a folder may be called: it ends up in object keys and in the server's script. */
export const FOLDER = /^[A-Za-z0-9._-]{1,64}(\/[A-Za-z0-9._-]{1,64}){0,7}$/;
/** Access keys and secrets of every provider fit this; none has a quote, space or colon. */
export const S3_SECRET = /^[A-Za-z0-9+/=._-]{8,256}$/;

export interface S3Form {
    provider: unknown;
    endpoint?: unknown;
    region?: unknown;
    bucket: unknown;
    folder?: unknown;
}

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** The endpoint's host, from what people paste: "https://x.r2.cloudflarestorage.com/", "s3.us-west-004.backblazeb2.com"... */
function hostOf(raw: string): string {
    return raw.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase();
}

/** The address a connection uses, or what is wrong with the form. */
export function s3Target(form: S3Form): { target: S3Target } | { error: string; field: string } {
    const provider = text(form.provider) as S3Provider;
    if (!S3_PROVIDERS.includes(provider)) return { error: "Choose a storage provider.", field: "provider" };

    const endpoint = hostOf(text(form.endpoint));
    let region = text(form.region).toLowerCase();
    let host = "";

    if (provider === "aws") {
        region ||= "us-east-1";
        if (!REGION.test(region)) return { error: "That isn't an AWS region. It looks like eu-west-2.", field: "region" };
        host = `s3.${region}.amazonaws.com`;
    } else if (provider === "r2") {
        // The account id alone, or the endpoint R2 shows (also for EU and FedRAMP buckets).
        const id = /^[a-f0-9]{32}$/.exec(endpoint)?.[0];
        host = id ? `${id}.r2.cloudflarestorage.com` : endpoint;
        if (!/^[a-f0-9]{32}(\.[a-z]+)?\.r2\.cloudflarestorage\.com$/.test(host)) {
            return { error: "Paste the S3 API address from the bucket's settings in Cloudflare (https://<account id>.r2.cloudflarestorage.com).", field: "endpoint" };
        }
        region = "auto";
    } else if (provider === "b2") {
        const m = /^s3\.([a-z0-9-]+)\.backblazeb2\.com$/.exec(endpoint);
        if (!m) return { error: "Paste the bucket's Endpoint from Backblaze, like s3.us-west-004.backblazeb2.com.", field: "endpoint" };
        [host, region] = [endpoint, m[1]];
    } else if (provider === "spaces") {
        // The Space's own address works too: name.nyc3.digitaloceanspaces.com.
        const m = /^(?:[a-z0-9-]+\.)?([a-z]{3}\d)\.digitaloceanspaces\.com$/.exec(endpoint) ?? /^([a-z]{3}\d)$/.exec(endpoint || region);
        if (!m) return { error: "Paste the Space's endpoint, like nyc3.digitaloceanspaces.com.", field: "endpoint" };
        [host, region] = [`${m[1]}.digitaloceanspaces.com`, m[1]];
    } else if (provider === "wasabi") {
        const m = /^s3\.(?:([a-z0-9-]+)\.)?wasabisys\.com$/.exec(endpoint);
        if (!m) return { error: "Paste the bucket's service URL from Wasabi, like s3.eu-central-1.wasabisys.com.", field: "endpoint" };
        [host, region] = [endpoint, m[1] ?? "us-east-1"];
    } else {
        host = endpoint;
        region ||= "us-east-1";
        if (!HOST.test(host)) return { error: "Paste the S3 endpoint's address, like s3.example.com. It must be a name, not an IP address.", field: "endpoint" };
        if (!REGION.test(region)) return { error: "The region has only letters, numbers and dashes. Leave it empty if your provider doesn't mention one.", field: "region" };
    }
    if (!HOST.test(host)) return { error: "That endpoint doesn't look right.", field: "endpoint" };

    const bucket = text(form.bucket);
    if (!(provider === "aws" ? AWS_BUCKET : BUCKET).test(bucket)) {
        return { error: "That isn't a valid bucket name. Copy it from your provider's console.", field: "bucket" };
    }
    const folder = text(form.folder).replace(/^\/+|\/+$/g, "") || "tylix-backups";
    if (!FOLDER.test(folder) || folder.split("/").some((p) => p === "." || p === "..")) {
        return { error: "The folder can have letters, numbers, . _ - and / between parts.", field: "folder" };
    }

    // Virtual hosts need a certificate for bucket.host: one with dots in its name doesn't match.
    const pathStyle = provider !== "aws" || bucket.includes(".");
    return { target: { provider, host, region, bucket, pathStyle, folder } };
}

/** The saved target, or null when the JSON isn't one (a Dropbox row, or damaged). */
export function readTarget(raw: unknown): S3Target | null {
    try {
        const v = JSON.parse(String(raw ?? ""));
        const again = s3Target({ provider: v.provider, endpoint: v.host, region: v.region, bucket: v.bucket, folder: v.folder });
        return "target" in again && again.target.host === v.host ? { ...again.target, region: String(v.region) } : null;
    } catch {
        return null;
    }
}

/** The host requests go to, and the path before the key. */
export function addressOf(t: Pick<S3Target, "host" | "bucket" | "pathStyle">): { host: string; base: string } {
    return t.pathStyle ? { host: t.host, base: `/${t.bucket}` } : { host: `${t.bucket}.${t.host}`, base: "" };
}

/** "bucket / folder" as people think of it. */
export function describeTarget(t: S3Target): string {
    return `${PROVIDER_NAMES[t.provider]}: ${t.bucket}/${t.folder}`;
}

// ---- signing (AWS Signature Version 4) ----

export const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
export const sha256Hex = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();

/** RFC 3986, as SigV4 wants it: everything but A-Z a-z 0-9 - _ . ~ is escaped. */
export const uriEncode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export interface SignInput {
    method: string;
    host: string;
    /** Already escaped, as it goes on the wire. */
    path: string;
    query?: [string, string][];
    headers?: Record<string, string>;
    payloadHash: string;
    accessKey: string;
    secretKey: string;
    region: string;
    /** 20130524T000000Z */
    amzDate: string;
    service?: string;
}

/** The headers a request needs, Authorization included. */
export function signV4(r: SignInput): Record<string, string> {
    const service = r.service ?? "s3";
    const day = r.amzDate.slice(0, 8);
    const headers: Record<string, string> = { ...r.headers, host: r.host, "x-amz-content-sha256": r.payloadHash, "x-amz-date": r.amzDate };
    const names = Object.keys(headers).map((k) => k.toLowerCase()).sort();
    const value = (name: string) => String(Object.entries(headers).find(([k]) => k.toLowerCase() === name)![1]).trim().replace(/\s+/g, " ");
    const query = (r.query ?? [])
        .map(([k, v]) => [uriEncode(k), uriEncode(v)])
        .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
        .map(([k, v]) => `${k}=${v}`)
        .join("&");
    const canonical = [r.method, r.path, query, ...names.map((n) => `${n}:${value(n)}`), "", names.join(";"), r.payloadHash].join("\n");
    const scope = `${day}/${r.region}/${service}/aws4_request`;
    const toSign = ["AWS4-HMAC-SHA256", r.amzDate, scope, sha256Hex(canonical)].join("\n");
    const key = hmac(hmac(hmac(hmac(`AWS4${r.secretKey}`, day), r.region), service), "aws4_request");
    const signature = createHmac("sha256", key).update(toSign).digest("hex");
    return {
        ...headers,
        authorization: `AWS4-HMAC-SHA256 Credential=${r.accessKey}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
    };
}

export const amzDate = (at = new Date()) => at.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");

// ---- checking a connection ----

interface Answer {
    status: number;
    headers: http.IncomingHttpHeaders;
    body: string;
}

/** For tests: plain http to a local fake on its own port, through a lookup of their own. */
export interface CheckOptions {
    lookup?: LookupFunction;
    insecureHttp?: boolean;
    port?: number;
    timeoutMs?: number;
}

function send(method: string, url: URL, headers: Record<string, string>, body: string, o: CheckOptions): Promise<Answer> {
    return new Promise((resolve, reject) => {
        const req = (o.insecureHttp ? http : https).request(url, {
            method,
            headers: { ...headers, "content-length": String(Buffer.byteLength(body)) },
            agent: false,
            lookup: o.lookup ?? publicOnly,
            timeout: o.timeoutMs ?? 15_000,
        });
        req.on("timeout", () => req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
        req.on("error", reject);
        req.on("response", (res) => {
            const parts: Buffer[] = [];
            let size = 0;
            res.on("data", (c: Buffer) => {
                size += c.length;
                if (size <= 64 * 1024) parts.push(c);
            });
            res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts).toString("utf8") }));
            res.on("error", reject);
        });
        req.end(body);
    });
}

const codeOf = (a: Answer) => /<Code>([^<]{1,100})<\/Code>/.exec(a.body)?.[1] ?? "";

/** What went wrong, for people. */
function problemOf(a: Answer, step: "write" | "list" | "delete"): string {
    const code = codeOf(a);
    if (code === "InvalidAccessKeyId" || code === "InvalidToken" || (a.status === 401 && !code)) {
        return "The access key isn't known to the provider. Copy the access key ID again, and check that it belongs to this account.";
    }
    if (code === "SignatureDoesNotMatch") return "The secret access key doesn't match the access key ID. Copy the secret again (it is only shown once when the key is made).";
    if (code === "NoSuchBucket" || (a.status === 404 && step === "write")) return "There is no bucket with that name at this endpoint. Check the name, and the region or endpoint it is in.";
    if (a.status === 403 || code === "AccessDenied") {
        if (step === "write") return "The key isn't allowed to write to this bucket. Give it read and write access to the bucket (for AWS: s3:PutObject, s3:ListBucket and s3:DeleteObject).";
        if (step === "list") return "The key can write files but not list them, so old copies can't be cleaned up. Allow listing the bucket (s3:ListBucket on AWS).";
        return "The key can write files but not delete them, so old copies can't be cleaned up. Allow deleting (s3:DeleteObject on AWS). A bucket with Object Lock can't be used.";
    }
    return `The storage answered HTTP ${a.status}${code ? ` (${code})` : ""} when Flux tried to ${step === "write" ? "write a test file" : step === "list" ? "list the folder" : "delete its test file"}.`;
}

/** The region AWS says the bucket is in, when it isn't the one asked. */
function regionHint(a: Answer): string {
    const h = a.headers["x-amz-bucket-region"];
    const header = Array.isArray(h) ? h[0] : h;
    const fromBody = /<Region>([a-z0-9-]{2,32})<\/Region>/.exec(a.body)?.[1];
    const region = header || fromBody || "";
    return REGION.test(region) ? region : "";
}

/**
 * Writes, lists and deletes a small file in the folder, which is everything the
 * backup script does. Returns the target to save (its region corrected when AWS
 * said where the bucket is) or what went wrong. Never throws.
 */
export async function checkS3(target: S3Target, accessKey: string, secretKey: string, o: CheckOptions = {}): Promise<{ target: S3Target } | { error: string }> {
    let t = { ...target };
    const key = `${t.folder}/.tylix-check-${randomBytes(6).toString("hex")}`;
    const call = async (method: string, query: [string, string][], body: string, path = `/${key}`) => {
        const { host, base } = addressOf(t);
        // The folder listing is "/" or "/bucket/", like the script asks for it.
        const fullPath = base + path;
        const headers = signV4({ method, host, path: fullPath, query, payloadHash: sha256Hex(body), accessKey, secretKey, region: t.region, amzDate: amzDate() });
        delete headers.host;
        const qs = query.map(([k, v]) => `${uriEncode(k)}=${uriEncode(v)}`).join("&");
        const url = new URL(`${o.insecureHttp ? "http" : "https"}://${host}${fullPath}${qs ? `?${qs}` : ""}`);
        if (o.port) url.port = String(o.port);
        return send(method, url, headers, body, o);
    };

    try {
        let put = await call("PUT", [], "Tylix Flux can write here. This file is deleted straight away.\n");
        const hint = regionHint(put);
        if (put.status >= 300 && t.provider === "aws" && hint && hint !== t.region) {
            t = { ...t, region: hint, host: `s3.${hint}.amazonaws.com` };
            put = await call("PUT", [], "Tylix Flux can write here. This file is deleted straight away.\n");
        }
        if (put.status !== 200) return { error: problemOf(put, "write") };

        const list = await call("GET", [["list-type", "2"], ["prefix", `${t.folder}/.tylix-check-`]], "", "/");
        const del = await call("DELETE", [], "");
        if (list.status !== 200) return { error: problemOf(list, "list") };
        if (del.status !== 204 && del.status !== 200) return { error: problemOf(del, "delete") };
        return { target: t };
    } catch (error) {
        const code = String((error as { code?: string }).code ?? "");
        if (error instanceof PrivateAddress) return { error: "That endpoint points at a private address, which Flux won't connect to." };
        if (/^(ENOTFOUND|EAI_|ENODATA)/.test(code)) return { error: `The endpoint ${t.host} doesn't exist. Check its address.` };
        if (/CERT|SELF_SIGNED|UNABLE_TO_|^ERR_(TLS|SSL)|^EPROTO/.test(code)) return { error: "The endpoint's HTTPS certificate isn't valid, so Flux won't send keys to it." };
        return { error: `Couldn't reach ${t.host}. Check the endpoint and try again.` };
    }
}
