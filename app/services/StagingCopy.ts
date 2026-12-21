/**
 * Staging copies: a second site on the same server with a copy of a live
 * site's databases and uploaded files, to try a branch or a change safely.
 *
 * What a copy is
 *   - a normal site (its own unix user, folder, nginx site and port), with
 *     the live site's type, repository and settings, on the branch you pick.
 *     sites.staging_of points at the live site; sites.staging_info holds the
 *     rest (StagingInfo, JSON).
 *   - each chosen database copied into a new one ("<name>_staging"), owned by
 *     a new database user that can't touch the live databases
 *   - the live environment, with the database names, users and passwords
 *     swapped for the copies' and the live domain swapped for the copy's in
 *     URLs. Laravel copies also get their own Redis and cache prefix (so they
 *     can't clear or steal the live site's cache and queues) and stop sending
 *     email (MAIL_MAILER=log). Everything changed is listed in the log.
 *   - the files a deploy can't bring back: a zero-downtime site's shared
 *     folder (except .env), or every file git doesn't track (uploads,
 *     storage), minus what a deploy rebuilds (node_modules, vendor, caches)
 *   - hidden from search engines (X-Robots-Tag: noindex), and behind a
 *     password unless you turn that off. Let's Encrypt still gets through.
 *
 * Not copied: workers, cron jobs, plugins, SSL, auto deploy and redirects.
 * Nothing is ever copied back to the live site: to ship what you tried,
 * merge the branch and deploy the live site.
 *
 * How it runs
 *   The route saves the row ("pending") and dispatches the StagingCopy job,
 *   which runs StagingCopy.run(): databases, environment, then the normal
 *   site setup (SiteProvisioner), files, nginx, and a first deploy. Refresh
 *   repeats the database and/or file copy on an existing copy. Every step
 *   can run again: a database copy starts from an empty database, files are
 *   copied over what is there.
 *
 * Safety: every name that reaches a shell or SQL is checked against a strict
 * pattern right before use, scripts run as root through base64 (no quoting),
 * and a copy never writes to the live site's folder or databases (they are
 * only read: mysqldump --single-transaction, pg_dump).
 */

import { createHash, randomBytes } from "node:crypto";
import { Site } from "../models/Site.js";
import { Server } from "../models/Server.js";
import { DbUser } from "../models/DbUser.js";
import { ServerDatabase } from "../models/ServerDatabase.js";
import { CryptoService } from "./CryptoService.js";
import { DatabaseManager, generatePassword } from "./DatabaseManager.js";
import { engineLabel, engineOf, type DbEngine } from "./DatabaseEnv.js";
import { checkDatabaseName, checkDbUserName } from "../validators/DatabaseValidator.js";
import { getType } from "./SiteTypes.js";
import { serverTarget } from "./Shell.js";
import { sshExec } from "./Ssh.js";
import { teamIdOfRow } from "./TeamScope.js";
import { CopyEvents } from "./CopyEvents.js";

const s = (v: unknown) => String(v ?? "");

const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const USER = /^[a-z][a-z0-9_-]{0,31}$/;
const SAFE_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/** Hours a copy may say "running" before a new one is allowed (the worker may have died). */
export const STALE_TASK_MS = 6 * 3600_000;

// ---------------------------------------------------------------- the stored info

export interface StagingDb {
    source_id: number;
    copy_id: number;
    source_name: string;
    copy_name: string;
    engine: DbEngine;
}

export interface StagingTask {
    kind: "create" | "refresh";
    state: "running" | "done" | "failed";
    step: string;
    started_at: number;
    finished_at: number;
    error: string;
}

/** A copy made for a pull / merge request (services/Previews.ts). */
export interface PreviewMeta {
    number: number;
    title: string;
    url: string;
    author: string;
    branch: string;
    head_sha: string;
    /** The comment Flux keeps up to date on the pull request ("" until posted). */
    comment_id: string;
    /** What the comment last said (a state key), so it is only edited when that changes. */
    reported: string;
    /** HTTPS was asked for once (after the first good deploy). */
    ssl_tried: boolean;
    /** The pull request was closed: the preview is deleted once nothing runs on it. */
    closed_at: number;
}

export interface StagingInfo {
    /** Databases to copy (live ids), as chosen when the copy was made. */
    requested: number[];
    databases: StagingDb[];
    /** Database users made for the copy, dropped with it. */
    db_user_ids: number[];
    copy_files: boolean;
    protect: boolean;
    auth_user: string;
    /** Encrypted. */
    auth_password: string;
    task: StagingTask | null;
    /** Ends the copies' database names: "_staging", or "_pr12" for a preview. */
    suffix: string;
    preview: PreviewMeta | null;
    /**
     * Copy the data from this staging copy of the same live site instead of
     * from the live site (previews: lighter on the live databases, and a
     * cleaned-up data set stays cleaned up). 0: from the live site.
     */
    copy_from: number;
}

const SUFFIX = /^_[a-z0-9]{1,15}$/;

function readPreview(v: unknown): PreviewMeta | null {
    if (!v || typeof v !== "object") return null;
    const p = v as Record<string, unknown>;
    const number = Number(p.number);
    if (!Number.isInteger(number) || number <= 0) return null;
    return {
        number,
        title: s(p.title).slice(0, 200),
        url: s(p.url),
        author: s(p.author),
        branch: s(p.branch),
        head_sha: s(p.head_sha),
        comment_id: s(p.comment_id),
        reported: s(p.reported).slice(0, 200),
        ssl_tried: p.ssl_tried === true,
        closed_at: Number(p.closed_at) || 0,
    };
}

export function readInfo(raw: unknown): StagingInfo {
    let v: Partial<StagingInfo> = {};
    try {
        v = raw ? JSON.parse(s(raw)) : {};
    } catch {
        v = {};
    }
    const ids = (x: unknown) => (Array.isArray(x) ? x.map(Number).filter((n) => Number.isInteger(n) && n > 0) : []);
    return {
        requested: ids(v.requested),
        databases: Array.isArray(v.databases)
            ? v.databases
                  .filter((d) => d && Number(d.source_id) > 0)
                  .map((d) => ({
                      source_id: Number(d.source_id),
                      copy_id: Number(d.copy_id) || 0,
                      source_name: s(d.source_name),
                      copy_name: s(d.copy_name),
                      engine: engineOf(d.engine),
                  }))
            : [],
        db_user_ids: ids(v.db_user_ids),
        copy_files: v.copy_files !== false,
        protect: v.protect !== false,
        auth_user: s(v.auth_user) || "staging",
        auth_password: s(v.auth_password),
        task: v.task && typeof v.task === "object" ? (v.task as StagingTask) : null,
        suffix: SUFFIX.test(s(v.suffix)) ? s(v.suffix) : "_staging",
        preview: readPreview(v.preview),
        copy_from: Number(v.copy_from) > 0 ? Number(v.copy_from) : 0,
    };
}

export const taskRunning = (info: StagingInfo, now = Date.now()) =>
    info.task?.state === "running" && now - Number(info.task.started_at) < STALE_TASK_MS;

// ---------------------------------------------------------------- what can be copied

interface SiteLike {
    type: string;
    status: string;
    source_control_id: unknown;
    repository: unknown;
    staging_of?: unknown;
    origin?: unknown;
}

/** Why a site can't get a staging copy, or "" when it can. */
export function unsupportedReason(site: SiteLike): string {
    if (Number(site.staging_of) > 0) return "This is already a staging copy. Make copies of the live site instead.";
    if (site.status !== "ready") return "The site isn't ready yet.";
    if (site.origin === "import") return "Imported sites can't be copied yet: Flux didn't set up their folders.";
    if (getType(site.type)?.usesRepository === false) return "Only sites deployed from a repository can be copied for now.";
    if (site.type === "docker") return "Docker sites can't be copied yet: their compose file can name fixed ports and containers.";
    if (!Number(site.source_control_id) || !s(site.repository)) return "The site has no repository to deploy the copy from.";
    return "";
}

export function suggestDomain(domain: string): string {
    return `staging.${domain.replace(/^www\./, "")}`;
}

/** A free name made from `base` and a suffix, at most `max` characters, matching `pattern`. */
function freeName(base: string, suffix: string, max: number, taken: Set<string>, pattern: RegExp): string {
    for (let n = 1; n < 1000; n++) {
        const tail = n === 1 ? suffix : `${suffix}${n}`;
        const name = base.slice(0, max - tail.length).replace(/[_-]+$/, "") + tail;
        if (pattern.test(name) && !taken.has(name)) return name;
    }
    throw new Error("No free name.");
}

/** The copy's unix user: "<live>_stg", unique on the server. */
export const suggestUser = (live: string, taken: string[]) => freeName(live, "_stg", 32, new Set(taken), USER);

/** The copy of a database: "<name>_staging" (or another suffix), unique among the server's databases of that engine. */
export const copyDbName = (name: string, taken: string[], engine: DbEngine, suffix = "_staging") =>
    freeName(name, suffix, engine === "postgres" ? 63 : 64, new Set(taken), SAFE_NAME);

/** A preview's unix user: "<live>_pr12", unique on the server. */
export const previewUser = (live: string, number: number, taken: string[]) => freeName(live, `_pr${number}`, 32, new Set(taken), USER);

/** The first port from 3000 up that no app site on the server uses. */
export function freePort(taken: number[]): number {
    const used = new Set(taken);
    let port = 3000;
    while (used.has(port)) port++;
    return port;
}

/** The copy's database user: "<unix user>_db" with "-" as "_". */
export const copyDbUser = (unixUser: string, taken: string[]) =>
    freeName(unixUser.replace(/-/g, "_"), "_db", 32, new Set(taken), /^[a-z][a-z0-9_]{0,31}$/);

// ---------------------------------------------------------------- the environment

const NAME_KEYS = /^(DB_DATABASE|DB_NAME|DATABASE_NAME|DATABASE_DB|MYSQL_DATABASE|POSTGRES_DB|PGDATABASE|DATABASE)$/;
const USER_KEYS = /^(DB_USERNAME|DB_USER|DATABASE_USER|DATABASE_USERNAME|MYSQL_USER|POSTGRES_USER|PGUSER|SPRING_DATASOURCE_USERNAME)$/;
const LINE = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_.]*)(\s*=\s*)(.*)$/;
const esc = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function unquote(raw: string): { q: string; v: string; rest: string } {
    const m = /^(["'])(.*)\1(\s+#.*)?$/.exec(raw);
    return m ? { q: m[1], v: m[2], rest: m[3] ?? "" } : { q: "", v: raw, rest: "" };
}

/** Databases on the server that the environment points at. */
export function databasesInEnv(env: string, dbs: { id: number; name: string }[]): number[] {
    const found = new Set<number>();
    for (const line of env.split("\n")) {
        const m = LINE.exec(line);
        if (!m) continue;
        const key = m[2].toUpperCase();
        const { v } = unquote(m[4].trim());
        for (const db of dbs) {
            const name = esc(db.name);
            if (NAME_KEYS.test(key) && v === db.name) found.add(db.id);
            else if (new RegExp(`//[^/?#\\s]*/${name}(?=$|[?#;])`).test(v)) found.add(db.id);
            else if (new RegExp(`(^|;)\\s*(Database|Initial Catalog)\\s*=\\s*${name}\\s*(;|$)`, "i").test(v)) found.add(db.id);
        }
    }
    return dbs.filter((d) => found.has(d.id)).map((d) => d.id);
}

export interface DbSwap {
    from: { name: string; user: string; password: string };
    to: { name: string; user: string; password: string };
}

/**
 * The live environment for the copy. Returns the text and a line per change
 * (keys only, never values).
 */
export function rewriteEnv(
    env: string,
    swaps: DbSwap[],
    from: { domain: string },
    to: { domain: string; user: string; laravel: boolean },
): { text: string; changes: string[] } {
    const changes = new Set<string>();
    const fromHost = esc(from.domain.replace(/^www\./, ""));
    const url = new RegExp(`(\\b[a-z][a-z0-9+.-]*://)(?:www\\.)?${fromHost}(?=[:/?#]|$)`, "gi");
    const sameHost = (h: string) => {
        const host = h.trim().toLowerCase().replace(/:\d+$/, "");
        return host === from.domain || host === `www.${from.domain.replace(/^www\./, "")}` || host === from.domain.replace(/^www\./, "");
    };
    let hasRedis = false;
    const seen = new Set<string>();

    const lines = env.split("\n").map((line) => {
        const m = LINE.exec(line);
        if (!m) return line;
        const key = m[2];
        const KEY = key.toUpperCase();
        seen.add(KEY);
        if (/^REDIS_(HOST|URL)$/.test(KEY)) hasRedis = true;
        const { q, v, rest } = unquote(m[4].trim());
        let out = v;

        for (const { from: a, to: b } of swaps) {
            if (NAME_KEYS.test(KEY) && out === a.name) out = b.name;
            if (USER_KEYS.test(KEY) && out === a.user) out = b.user;
            if (a.password.length >= 8 && out.includes(a.password)) out = out.split(a.password).join(b.password);
            if (/^(jdbc:)?[a-z][a-z0-9+.-]*:\/\//i.test(out)) {
                out = out.replace(new RegExp(`//${esc(a.user)}(?=[:@])`, "g"), `//${b.user}`);
                out = out.replace(new RegExp(`(//[^/?#\\s]*/)${esc(a.name)}(?=$|[?#;])`), `$1${b.name}`);
            }
            if (out.includes(";") || /^\s*(Server|Host|Data Source)\s*=/i.test(out)) {
                out = out.replace(new RegExp(`((?:^|;)\\s*(?:Database|Initial Catalog)\\s*=\\s*)${esc(a.name)}(?=\\s*(;|$))`, "gi"), `$1${b.name}`);
                out = out.replace(new RegExp(`((?:^|;)\\s*(?:User(?: ?Id)?|Username|Uid)\\s*=\\s*)${esc(a.user)}(?=\\s*(;|$))`, "gi"), `$1${b.user}`);
            }
        }

        // The live domain in URLs, and host lists (SESSION_DOMAIN, SANCTUM_STATEFUL_DOMAINS).
        out = out.replace(url, `$1${to.domain}`);
        if (/^[a-z0-9.,:*\s-]+$/i.test(out) && out.includes(".")) {
            out = out
                .split(",")
                .map((h) => {
                    const t = h.trim();
                    if (t.startsWith(".") && sameHost(t.slice(1))) return h.replace(t, `.${to.domain}`);
                    return sameHost(t) ? h.replace(t.replace(/:\d+$/, ""), to.domain) : h;
                })
                .join(",");
        }

        if (out === v) return line;
        changes.add(key);
        return `${m[1]}${key}${m[3]}${q}${out}${q}${rest}`;
    });

    const set = (key: string, value: string, why: string) => {
        const i = lines.findIndex((l) => LINE.exec(l)?.[2].toUpperCase() === key);
        if (i >= 0) lines[i] = `${key}=${value}`;
        else lines.push(`${key}=${value}`);
        changes.add(`${key} (${why})`);
    };
    if (to.laravel) {
        const prefix = `${to.user.replace(/-/g, "_")}_`;
        if (hasRedis) {
            set("REDIS_PREFIX", prefix, "its own Redis keys, apart from the live site's");
            set("CACHE_PREFIX", prefix, "its own cache, apart from the live site's");
        }
        set("MAIL_MAILER", "log", "email is written to the log instead of sent");
    }

    while (lines.length && lines[lines.length - 1] === "" && lines.length > 1 && lines[lines.length - 2] === "") lines.pop();
    return { text: lines.join("\n"), changes: [...changes] };
}

/** A custom deploy script's paths, moved to the copy's user and folder. */
export function rewriteScript(script: string, from: { user: string; domain: string }, to: { user: string; domain: string }): string {
    if (!script) return "";
    return script
        .split(`/home/${from.user}/${from.domain}`).join(`/home/${to.user}/${to.domain}`)
        .split(`/home/${from.user}/.flux/${from.domain}`).join(`/home/${to.user}/.flux/${to.domain}`)
        .split(`/home/${from.user}/`).join(`/home/${to.user}/`);
}

// ---------------------------------------------------------------- the password and nginx

export const newAuthPassword = () => randomBytes(12).toString("base64url");

/** An htpasswd line nginx reads ({SSHA}: salted SHA-1, RFC 2307). The password is random, so its hash needn't be slow. */
export function htpasswdLine(user: string, password: string, salt = randomBytes(8)): string {
    const digest = createHash("sha1").update(password, "utf8").update(salt).digest();
    return `${user}:{SSHA}${Buffer.concat([digest, salt]).toString("base64")}\n`;
}

/**
 * Goes into the site's server block (tylix-plugins/<domain>/staging.conf).
 * auth_basic takes a variable, and "off" turns it off: the Let's Encrypt
 * challenge must get through, and its location is in the vhost.
 */
export function nginxSnippet(domain: string, protect: boolean): string {
    const lines = [
        "# Flux: a staging copy (services/StagingCopy.ts). Search engines are asked not to index it.",
        'add_header X-Robots-Tag "noindex, nofollow" always;',
    ];
    if (protect) {
        lines.push(
            'set $flux_staging_auth "Staging copy";',
            'if ($uri ~ "^/\\.well-known/acme-challenge/") {',
            "    set $flux_staging_auth off;",
            "}",
            "auth_basic $flux_staging_auth;",
            `auth_basic_user_file /etc/nginx/tylix-plugins/${domain}/.staging-htpasswd;`,
        );
    }
    return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------- scripts (run as root)

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

/** Runs a bash script as root without any quoting: it travels as base64. */
export function asRootBash(sshUser: string, script: string): string {
    const run = `bash -c "$(echo ${b64(script)} | base64 -d)"`;
    return sshUser === "root" ? `${run} </dev/null 2>&1` : `sudo -n ${run} </dev/null 2>&1`;
}

function check(value: string, pattern: RegExp, what: string): string {
    if (!pattern.test(value)) throw new Error(`Unsafe ${what}: ${value}`);
    return value;
}

const FREE_SPACE = `
need_room() { # $1 bytes needed, $2 a path on the disk, $3 what
  local free
  free=$(df -PB1 "$2" | awk 'NR==2 {print $4}')
  if [ "$free" -lt $(( $1 + 1073741824 )) ]; then
    echo "Not enough free disk space for $3: it needs about $(( ($1 + 1073741824) / 1048576 )) MB, with 1 GB to spare, and $(( free / 1048576 )) MB is free." >&2
    exit 1
  fi
}
`;

/** Copies a MySQL database into an empty one. Definers become the copy's owner, so its views and triggers run as it. */
export function mysqlCopyScript(src: string, dst: string, owner: string): string {
    check(src, SAFE_NAME, "database name");
    check(dst, SAFE_NAME, "database name");
    check(owner, SAFE_NAME, "user name");
    return `set -euo pipefail
${FREE_SPACE}
command -v mysqldump >/dev/null 2>&1 || { echo "mysqldump isn't installed on this server." >&2; exit 1; }
SRC='${src}'; DST='${dst}'
mysql -NBe "SELECT 1 FROM information_schema.schemata WHERE schema_name='$SRC'" | grep -q 1 || { echo "The database $SRC isn't on the server any more." >&2; exit 1; }
NEED=$(mysql -NBe "SELECT COALESCE(SUM(data_length + index_length), 0) FROM information_schema.tables WHERE table_schema='$SRC'")
need_room "$NEED" "$(mysql -NBe 'SELECT @@datadir')" "a copy of $SRC"
FLAGS="--single-transaction --quick --routines --triggers --events --hex-blob --no-tablespaces"
if mysqldump --help 2>/dev/null | grep -q -- '--set-gtid-purged'; then FLAGS="$FLAGS --set-gtid-purged=OFF"; fi
echo "Copying $SRC to $DST (about $(( NEED / 1048576 )) MB of tables)"
mysqldump $FLAGS "$SRC" | sed -E 's/DEFINER=\`[^\`]+\`@\`[^\`]+\`/DEFINER=\`${owner}\`@\`localhost\`/g' | mysql "$DST"
echo "Copied $(mysql -NBe "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='$DST'") tables"
`;
}

/**
 * Copies a PostgreSQL database into an empty one, as its owner (so every
 * table belongs to the copy's user). Statements a plain owner may not run,
 * like comments on extensions, are reported, not fatal.
 */
export function pgCopyScript(src: string, dst: string, owner: string): string {
    check(src, SAFE_NAME, "database name");
    check(dst, SAFE_NAME, "database name");
    check(owner, SAFE_NAME, "user name");
    return `set -euo pipefail
${FREE_SPACE}
command -v pg_dump >/dev/null 2>&1 || { echo "pg_dump isn't installed on this server." >&2; exit 1; }
cd /tmp
PG="runuser -u postgres --"
SRC='${src}'; DST='${dst}'; OWNER='${owner}'
$PG psql -X -tAc "SELECT 1 FROM pg_database WHERE datname='$SRC'" | grep -q 1 || { echo "The database $SRC isn't on the server any more." >&2; exit 1; }
NEED=$($PG psql -X -tAc "SELECT pg_database_size('$SRC')")
need_room "$NEED" "$($PG psql -X -tAc 'SHOW data_directory')" "a copy of $SRC"
echo "Copying $SRC to $DST (about $(( NEED / 1048576 )) MB)"
ERR=$(mktemp); DUMP_FAILED=$(mktemp -u)
{ $PG pg_dump --no-owner --no-acl "$SRC" || touch "$DUMP_FAILED"; } | $PG env PGOPTIONS="-c role=$OWNER" psql -X -q -d "$DST" >/dev/null 2>"$ERR" || true
if [ -e "$DUMP_FAILED" ]; then rm -f "$DUMP_FAILED" "$ERR"; echo "pg_dump couldn't read $SRC." >&2; exit 1; fi
PROBLEMS=$(grep -c 'ERROR' "$ERR" || true)
if [ "$PROBLEMS" -gt 0 ]; then
  echo "PostgreSQL reported $PROBLEMS statement(s) the copy's owner couldn't run (often comments on extensions). The first:"
  grep 'ERROR' "$ERR" | head -n 5
fi
rm -f "$ERR"
echo "Copied $($PG psql -X -tAc "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema')" -d "$DST") tables"
`;
}

/** What a deploy rebuilds, or what the copy gets from Flux: never copied. */
export const NOT_COPIED = {
    anywhere: [".git", "node_modules", "__pycache__"],
    top: [
        ".env", ".env.*", "vendor", ".next", ".nuxt", ".output", "dist", "build", "target", ".venv", "venv",
        "bootstrap/cache", "storage/framework/cache", "storage/framework/views", "storage/framework/sessions",
        "storage/logs", "public/build", "public/hot",
    ],
};

/**
 * Copies the live site's files a deploy can't bring back into the copy's
 * folder, then gives them to the copy's user.
 */
export function filesScript(o: { fromUser: string; fromDomain: string; toUser: string; toDomain: string; zeroDowntime: boolean }): string {
    check(o.fromUser, USER, "user");
    check(o.toUser, USER, "user");
    check(o.fromDomain, DOMAIN, "domain");
    check(o.toDomain, DOMAIN, "domain");
    const anywhere = NOT_COPIED.anywhere.map((p) => `--exclude='${p}'`).join(" ");
    const top = NOT_COPIED.top.map((p) => `--exclude='${p}'`).join(" ");
    const du = [...NOT_COPIED.anywhere, ...NOT_COPIED.top.filter((p) => !p.includes("/"))].map((p) => `--exclude='${p}'`).join(" ");
    return `set -euo pipefail
${FREE_SPACE}
FROM_USER='${o.fromUser}'; FROM_DOMAIN='${o.fromDomain}'; TO_USER='${o.toUser}'; TO_DOMAIN='${o.toDomain}'
DST="/home/$TO_USER/$TO_DOMAIN"
[ -d "$DST" ] || { echo "The copy's folder $DST isn't there." >&2; exit 1; }
LIST=$(mktemp); CODE=$(mktemp)
trap 'rm -f "$LIST" "$CODE"' EXIT
if [ ${o.zeroDowntime ? 1 : 0} = 1 ]; then
  SRC="/home/$FROM_USER/.flux/$FROM_DOMAIN/shared"
  [ -d "$SRC" ] || { echo "The live site has no shared folder, so there are no files to copy."; exit 0; }
  echo "Copying the live site's shared folder (uploads and other files kept between releases)"
  (cd "$SRC" && find . -mindepth 1 -maxdepth 1 ! -name '.env' ! -name '.env.*' -printf '%P\\0') > "$LIST"
else
  SRC="/home/$FROM_USER/$FROM_DOMAIN"
  [ -d "$SRC" ] || { echo "The live site's folder $SRC isn't there." >&2; exit 1; }
  if [ -d "$SRC/.git" ]; then
    echo "Copying the files git doesn't track (uploads, storage...)"
    git -c safe.directory="$SRC" -C "$SRC" ls-files -z --others --directory > "$LIST"
  else
    echo "The live site's folder isn't a git checkout, so all of it is copied, except what a deploy rebuilds."
    (cd "$SRC" && find . -mindepth 1 -maxdepth 1 -printf '%P\\0') > "$LIST"
  fi
fi
if [ ! -s "$LIST" ]; then echo "There are no files to copy."; exit 0; fi
cd "$SRC"
NEED=$( (du -scb ${du} --files0-from="$LIST" 2>/dev/null || true) | tail -n 1 | cut -f1)
[ -n "$NEED" ] || NEED=0
need_room "$NEED" "$DST" "the files"
# Excludes go first: tar applies them only to the names that follow.
{ tar --warning=no-file-changed --warning=no-file-removed --no-anchored ${anywhere} --anchored ${top} --null -T "$LIST" -cf - ; echo $? > "$CODE"; } | tar -C "$DST" -xpf -
if [ "$(cat "$CODE")" -gt 1 ]; then echo "Couldn't read some of the live site's files." >&2; exit 1; fi
chown -R "$TO_USER:$TO_USER" "$DST"
echo "Copied about $(( NEED / 1048576 )) MB of files"
`;
}

/** Puts the staging snippet (and the password file) in the copy's server block, tested before reload. */
/** Package managers' download caches in a home folder (never build output or anything secret). */
export const CACHE_DIRS = [
    ".npm",
    ".cache/yarn",
    ".yarn/berry/cache",
    ".local/share/pnpm/store",
    ".bun/install/cache",
    ".cache/composer",
    ".composer/cache",
    ".cache/pip",
    ".cache/go-build",
    "go/pkg/mod",
    ".cargo/registry",
    ".cargo/git",
    ".m2/repository",
    ".gradle/caches",
    ".nuget/packages",
];

/**
 * Bash that copies the live site's package caches into a new copy's home,
 * so the copy's first install reads packages from disk instead of
 * downloading them all again. Best effort: always exits 0.
 *
 * Neither side runs as root: tar reads as the live site's user (so a
 * symlink planted in that home can't make root copy something it may not
 * read) and writes as the copy's user. Skipped when the disk would have less
 * than 1 GB left.
 */
export function cacheSeedBody(fromUser: string, toUser: string, homeRoot = "/home"): string {
    check(fromUser, USER, "user");
    check(toUser, USER, "user");
    if (!/^\/[A-Za-z0-9._\/-]+$/.test(homeRoot)) throw new Error("Bad home folder.");
    return `
set +e
FROM_USER='${fromUser}'
TO_USER='${toUser}'
FROM_HOME='${homeRoot}/${fromUser}'
TO_HOME='${homeRoot}/${toUser}'
run_as() { u="$1"; shift; if [ "$(id -u)" -eq 0 ]; then runuser -u "$u" -- "$@"; else sudo -n -u "$u" -- "$@"; fi; }
if [ ! -d "$FROM_HOME" ] || [ ! -d "$TO_HOME" ]; then echo "No package caches to reuse."; exit 0; fi
LIST=""
for d in ${CACHE_DIRS.join(" ")}; do
  if run_as "$FROM_USER" test -d "$FROM_HOME/$d" -a ! -L "$FROM_HOME/$d"; then LIST="$LIST $d"; fi
done
if [ -z "$LIST" ]; then echo "The live site has no package caches to reuse."; exit 0; fi
NEED=$( (cd "$FROM_HOME" && run_as "$FROM_USER" du -sk $LIST 2>/dev/null) | awk '{s+=$1} END {print s+0}')
FREE=$(df -Pk "$TO_HOME" | awk 'NR==2 {print $4}')
[ -n "$FREE" ] || FREE=0
if [ "$NEED" -gt $(( FREE - 1048576 )) ]; then
  echo "Not reusing the live site's package caches ($(( NEED / 1024 )) MB): the disk would have less than 1 GB left."
  exit 0
fi
if (cd "$FROM_HOME" && run_as "$FROM_USER" tar -cf - $LIST 2>/dev/null) | run_as "$TO_USER" tar -C "$TO_HOME" -xf - 2>/dev/null; then
  echo "Reused the live site's package caches ($(( NEED / 1024 )) MB):$LIST"
else
  echo "Couldn't reuse every package cache; the first install downloads what's missing."
fi
exit 0
`;
}

export function nginxScript(domain: string, snippet: string, htpasswd: string | null): string {
    check(domain, DOMAIN, "domain");
    return `set -euo pipefail
D='${domain}'
CONF="/etc/nginx/sites-available/$D.conf"
[ -f "$CONF" ] || { echo "The nginx config $CONF isn't there." >&2; exit 1; }
DIR="/etc/nginx/tylix-plugins/$D"
mkdir -p "$DIR"
cp "$CONF" "$CONF.flux-staging-bak"
if ! grep -qF "tylix-plugins/$D/" "$CONF"; then
  sed -i "/server_name /a include /etc/nginx/tylix-plugins/$D/*.conf;" "$CONF"
fi
echo '${b64(snippet)}' | base64 -d > "$DIR/staging.conf"
${htpasswd === null
    ? `rm -f "$DIR/.staging-htpasswd"`
    : `echo '${b64(htpasswd)}' | base64 -d > "$DIR/.staging-htpasswd"
if getent group www-data >/dev/null; then chgrp www-data "$DIR/.staging-htpasswd"; chmod 640 "$DIR/.staging-htpasswd";
elif getent group nginx >/dev/null; then chgrp nginx "$DIR/.staging-htpasswd"; chmod 640 "$DIR/.staging-htpasswd";
else chmod 644 "$DIR/.staging-htpasswd"; fi`}
if ! nginx -t >/dev/null 2>&1; then
  nginx -t 2>&1 || true
  rm -f "$DIR/staging.conf"
  mv "$CONF.flux-staging-bak" "$CONF"
  echo "nginx rejected the staging settings, so they were taken out again." >&2
  exit 1
fi
rm -f "$CONF.flux-staging-bak"
systemctl reload nginx
echo "nginx reloaded"
`;
}

// ---------------------------------------------------------------- running it

interface Row {
    id: number;
    user_id: number;
    team_id: number;
    server_id: number;
    type: string;
    domain: string;
    isolated_user: string;
    status: string;
    zero_downtime: number;
    env_content: string;
    log: string;
    staging_of: number | null;
    staging_info: string | null;
    [key: string]: unknown;
}

interface ServerRow {
    id: number;
    user_id: number;
    team_id: number;
    ssh_user: string;
    [key: string]: unknown;
}

interface DbUserRow {
    id: number;
    server_id: number;
    name: string;
    password: string;
    engine: string;
}

interface DbRow {
    id: number;
    server_id: number;
    db_user_id: number;
    name: string;
    engine: string;
    charset: string;
    collation: string;
}

const decrypt = (value: unknown) => {
    try {
        return value ? CryptoService.decrypt(s(value)) : "";
    } catch {
        return "";
    }
};

const isLaravel = (type: string) => /^(laravel|php)/.test(type);

class Stop extends Error {}

/** Copies a database's rows into the copy (made fresh). Returns the log lines. */
async function copyOne(
    server: ServerRow,
    target: ReturnType<typeof serverTarget>,
    copy: Row,
    info: StagingInfo,
    source: DbRow,
    say: (line: string) => Promise<void>,
    /** The database to dump: `source` itself, or its copy in the staging site the data comes from. */
    dumpFrom: DbRow = source,
): Promise<void> {
    const engine = engineOf(source.engine);

    // The copy's database user for this engine, made once.
    const users = (await DbUser.query().where("server_id", server.id).get()) as unknown as DbUserRow[];
    let owner = users.find((u) => info.db_user_ids.includes(Number(u.id)) && engineOf(u.engine) === engine) ?? null;
    if (!owner) {
        const name = copyDbUser(copy.isolated_user, users.filter((u) => engineOf(u.engine) === engine).map((u) => u.name));
        if (checkDbUserName(name, engine)) throw new Stop(`Couldn't pick a database user name for the copy.`);
        const password = generatePassword();
        const made = await DatabaseManager.createUser(target, name, password, engine);
        if (!made.ok) throw new Stop(`Couldn't create the database user ${name}: ${made.error}`);
        owner = (await DbUser.create({
            user_id: copy.user_id,
            team_id: copy.team_id,
            server_id: server.id,
            name,
            host: "localhost",
            password: CryptoService.encrypt(password),
            engine,
        })) as unknown as DbUserRow;
        info.db_user_ids.push(Number(owner.id));
        await Site.update(copy.id, { staging_info: JSON.stringify(info) });
        await say(`Created the database user ${name} for the copy.`);
    }

    // The copy's database: dropped and made again, so a retry starts empty.
    let entry = info.databases.find((d) => d.source_id === Number(source.id)) ?? null;
    const existing = entry ? ((await ServerDatabase.find(entry.copy_id)) as DbRow | null) : null;
    if (existing && entry) {
        const dropped = await DatabaseManager.dropDatabase(target, entry.copy_name, owner.name, engine);
        if (!dropped.ok) throw new Stop(`Couldn't empty ${entry.copy_name}: ${dropped.error}`);
    } else {
        const all = (await ServerDatabase.query().where("server_id", server.id).get()) as unknown as DbRow[];
        const name = copyDbName(source.name, all.filter((d) => engineOf(d.engine) === engine).map((d) => d.name), engine, info.suffix);
        if (checkDatabaseName(name, engine)) throw new Stop(`Couldn't pick a name for the copy of ${source.name}.`);
        entry = { source_id: Number(source.id), copy_id: 0, source_name: source.name, copy_name: name, engine };
    }

    const charset = engine === "mysql" ? s(source.charset) || "utf8mb4" : "UTF8";
    const collation = engine === "mysql" ? s(source.collation) || "utf8mb4_unicode_ci" : "";
    const made = await DatabaseManager.createDatabase(target, entry.copy_name, owner.name, charset, collation, engine);
    if (!made.ok) throw new Stop(`Couldn't create the database ${entry.copy_name}: ${made.error}`);

    if (!existing) {
        const row = (await ServerDatabase.create({
            user_id: copy.user_id,
            team_id: copy.team_id,
            server_id: server.id,
            db_user_id: owner.id,
            name: entry.copy_name,
            charset,
            collation,
            engine,
        })) as unknown as DbRow;
        entry.copy_id = Number(row.id);
        info.databases = [...info.databases.filter((d) => d.source_id !== entry!.source_id), entry];
        await Site.update(copy.id, { staging_info: JSON.stringify(info) });
    }

    const script = engine === "postgres"
        ? pgCopyScript(dumpFrom.name, entry.copy_name, owner.name)
        : mysqlCopyScript(dumpFrom.name, entry.copy_name, owner.name);
    const result = await sshExec(target, asRootBash(server.ssh_user, script), 3 * 3600_000);
    const out = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    if (out) await say(out);
    if (result.code !== 0) throw new Stop(`Copying ${source.name} failed. See the log.`);
}

/** The swaps that point the environment at the copies. */
async function swapsFor(info: StagingInfo): Promise<DbSwap[]> {
    const swaps: DbSwap[] = [];
    for (const d of info.databases) {
        const src = (await ServerDatabase.find(d.source_id)) as DbRow | null;
        const dst = (await ServerDatabase.find(d.copy_id)) as DbRow | null;
        if (!src || !dst) continue;
        const a = (await DbUser.find(src.db_user_id)) as DbUserRow | null;
        const b = (await DbUser.find(dst.db_user_id)) as DbUserRow | null;
        if (!a || !b) continue;
        swaps.push({
            from: { name: src.name, user: a.name, password: decrypt(a.password) },
            to: { name: dst.name, user: b.name, password: decrypt(b.password) },
        });
    }
    return swaps;
}

/** What a new copy is made with (the route and Previews have checked it). */
export interface NewCopy {
    domain: string;
    branch: string;
    isolatedUser: string;
    port: number;
    userId: number;
    databaseIds: number[];
    copyFiles: boolean;
    protect: boolean;
    authUser: string;
    /** Plain text; stored encrypted. Empty: a new one is made. */
    authPassword: string;
    suffix?: string;
    preview?: PreviewMeta | null;
    /** A staging copy of the same live site to copy the data from (see StagingInfo.copy_from). */
    copyFrom?: number;
}

export interface LiveSite {
    id: number;
    team_id: number;
    server_id: number;
    source_control_id: number;
    type: string;
    domain: string;
    isolated_user: string;
    php_version: string;
    repository: string;
    web_directory: string;
    app_directory: string;
    backend_directory: string;
    build_command: string;
    start_command: string;
    install_deps: number;
    spa_fallback: number;
    deploy_script: string;
    [key: string]: unknown;
}

export const StagingCopy = {
    /**
     * The databases on the live site's server a copy can be made of (not the
     * copies made for other staging sites or previews), and whether the live
     * environment uses each.
     */
    async databasesFor(live: { server_id: number; env_content: unknown }): Promise<{ id: number; name: string; engine: string; in_env: boolean }[]> {
        const dbs = (await ServerDatabase.query().where("server_id", live.server_id).get()) as unknown as DbRow[];
        const inEnv = new Set(databasesInEnv(decrypt(live.env_content), dbs.map((d) => ({ id: Number(d.id), name: d.name }))));
        const copies = new Set<number>();
        for (const row of (await Site.query().select("staging_info").where("server_id", live.server_id).whereNotNull("staging_of").get()) as unknown as Row[]) {
            for (const d of readInfo(row.staging_info).databases) copies.add(d.copy_id);
        }
        return dbs
            .filter((d) => !copies.has(Number(d.id)))
            .map((d) => ({ id: Number(d.id), name: d.name, engine: engineLabel(engineOf(d.engine)), in_env: inEnv.has(Number(d.id)) }));
    },

    /**
     * Saves the copy's row ("pending") and dispatches the CopyToStaging job.
     * Returns the new row, or null when it couldn't be saved.
     */
    async create(live: LiveSite, input: NewCopy): Promise<{ id: number; server_id: number; domain: string } | null> {
        const info: StagingInfo = {
            requested: input.databaseIds,
            databases: [],
            db_user_ids: [],
            copy_files: input.copyFiles,
            protect: input.protect,
            auth_user: input.authUser || "staging",
            auth_password: CryptoService.encrypt(input.authPassword || newAuthPassword()),
            task: { kind: "create", state: "running", step: "queued", started_at: Date.now(), finished_at: 0, error: "" },
            suffix: input.suffix && SUFFIX.test(input.suffix) ? input.suffix : "_staging",
            preview: input.preview ?? null,
            copy_from: Number(input.copyFrom) > 0 ? Number(input.copyFrom) : 0,
        };
        const row = (await Site.create({
            user_id: input.userId,
            team_id: Number(live.team_id),
            server_id: live.server_id,
            source_control_id: live.source_control_id,
            type: live.type,
            domain: input.domain,
            aliases: "[]",
            isolated_user: input.isolatedUser,
            php_version: live.php_version,
            port: input.port,
            repository: live.repository,
            branch: input.branch,
            web_directory: live.web_directory,
            app_directory: live.app_directory,
            backend_directory: live.backend_directory,
            build_command: live.build_command,
            start_command: live.start_command,
            install_deps: live.install_deps,
            spa_fallback: live.spa_fallback,
            deploy_script: rewriteScript(s(live.deploy_script), { user: live.isolated_user, domain: live.domain }, { user: input.isolatedUser, domain: input.domain }),
            env_content: "",
            status: "pending",
            step: "pending",
            error: "",
            log: "",
            staging_of: live.id,
            staging_info: JSON.stringify(info),
            ...(input.preview ? { preview_number: input.preview.number } : {}),
        })) as unknown as { id: number; server_id: number } | null;
        if (!row) return null;
        CopyEvents.notify(Number(row.id), Number(live.id));
        const { dispatch } = await import("@tylix/core");
        await dispatch("CopyToStaging", { siteId: row.id, kind: "create" });
        return { id: Number(row.id), server_id: Number(row.server_id), domain: input.domain };
    },

    /**
     * Makes the copy ("create") or copies the live data again ("refresh":
     * databases and/or files). Never throws: the outcome is on the row.
     */
    async run(siteId: number, kind: "create" | "refresh", what: { databases: boolean; files: boolean } = { databases: true, files: true }): Promise<void> {
        const copy = (await Site.find(siteId)) as Row | null;
        if (!copy || !Number(copy.staging_of)) return;
        const info = readInfo(copy.staging_info);

        let log = kind === "create" ? "" : `${s(copy.log).trim()}\n\n`;
        log += `==> ${kind === "create" ? "Making the staging copy" : "Copying the live data again"} (${new Date().toISOString()})\n`;
        const liveId = Number(copy.staging_of);
        const say = async (line: string) => {
            log += line.endsWith("\n") ? line : `${line}\n`;
            await Site.update(siteId, { log });
            CopyEvents.notify(siteId, liveId);
        };
        const task: StagingTask = { kind, state: "running", step: "databases", started_at: Date.now(), finished_at: 0, error: "" };
        const saveTask = async (patch: Partial<StagingTask>, extra: Record<string, unknown> = {}) => {
            Object.assign(task, patch);
            info.task = { ...task };
            await Site.update(siteId, { staging_info: JSON.stringify(info), ...extra });
            CopyEvents.notify(siteId, liveId);
        };

        try {
            await saveTask({}, kind === "create" ? { status: "creating", step: "databases", error: "" } : {});

            const live = (await Site.find(Number(copy.staging_of))) as Row | null;
            if (!live) throw new Stop("The live site no longer exists.");
            const server = (await Server.find(copy.server_id)) as ServerRow | null;
            if (!server || Number(live.server_id) !== Number(server.id) || (await teamIdOfRow(server)) !== Number(copy.team_id)) {
                throw new Stop("The server no longer exists, or the live site moved.");
            }
            for (const [v, re, what] of [[copy.domain, DOMAIN, "domain"], [live.domain, DOMAIN, "domain"], [copy.isolated_user, USER, "user"], [live.isolated_user, USER, "user"]] as const) {
                if (!re.test(s(v))) throw new Stop(`The stored ${what} ${s(v)} looks invalid.`);
            }
            const target = serverTarget(server as never);

            // Where the data comes from: the live site, or one of its staging copies.
            let from: Row | null = null;
            if (info.copy_from) {
                const row = (await Site.find(info.copy_from)) as Row | null;
                const usable = row && Number(row.staging_of) === Number(live.id) && !Number(row.preview_number) && Number(row.server_id) === Number(server.id) && row.status === "ready" && USER.test(s(row.isolated_user)) && DOMAIN.test(s(row.domain));
                if (usable) {
                    from = row;
                    await say(`Copying the data from the staging copy ${row.domain}, not from the live site.`);
                } else {
                    await say("The staging copy chosen to copy the data from isn't ready or no longer exists; copying from the live site.");
                }
            }
            const fromInfo = from ? readInfo(from.staging_info) : null;

            // 1. databases
            if (what.databases) {
                const ids = kind === "create" ? info.requested : info.databases.map((d) => d.source_id);
                for (const id of ids) {
                    const source = (await ServerDatabase.find(id)) as DbRow | null;
                    if (!source || Number(source.server_id) !== Number(server.id)) {
                        await say(`A database chosen for the copy (#${id}) is no longer on the server; skipped.`);
                        continue;
                    }
                    // From a staging copy: its copy of this database, when it has one.
                    let dumpFrom = source;
                    const theirs = fromInfo?.databases.find((d) => d.source_id === Number(source.id));
                    if (theirs) {
                        const row = (await ServerDatabase.find(theirs.copy_id)) as DbRow | null;
                        if (row && Number(row.server_id) === Number(server.id)) dumpFrom = row;
                    }
                    await say(dumpFrom === source ? `[Database ${source.name}]` : `[Database ${source.name}, from ${dumpFrom.name}]`);
                    await copyOne(server, target, copy, info, source, say, dumpFrom);
                }
                if (ids.length === 0) await say("No databases were chosen, so the copy uses whatever its environment points at.");
            }

            // 2. the environment (only when making the copy: later it's yours to edit)
            if (kind === "create") {
                await saveTask({ step: "environment" }, { step: "environment" });
                const swaps = await swapsFor(info);
                const env = rewriteEnv(decrypt(live.env_content), swaps, { domain: live.domain }, {
                    domain: copy.domain,
                    user: copy.isolated_user,
                    laravel: isLaravel(copy.type),
                });
                await Site.update(siteId, { env_content: env.text.trim() ? CryptoService.encrypt(env.text) : "" });
                await say(env.changes.length
                    ? `[Environment] Copied from the live site, with these changed for the copy: ${env.changes.join(", ")}.`
                    : "[Environment] Copied from the live site unchanged.");
                const pointed = databasesInEnv(env.text, ((await ServerDatabase.query().where("server_id", server.id).get()) as unknown as DbRow[]).filter((d) => !info.databases.some((x) => x.copy_id === Number(d.id))));
                if (pointed.length) await say("Warning: the environment still names a live database that wasn't copied. The copy will read and write it.");

                // 3. the site itself: user, clone, install, build, service, nginx
                await saveTask({ step: "setup" });
                const { SiteProvisioner } = await import("./SiteProvisioner.js");
                const ok = await SiteProvisioner.run(siteId, { finish: false, keepLog: log, seedCachesFrom: (from ?? live).isolated_user });
                const after = (await Site.find(siteId)) as Row | null;
                log = s(after?.log);
                if (!ok) throw new Stop(s(after?.error) || "Setting up the copy failed.");
            }

            // 4. files
            if (what.files && info.copy_files) {
                await saveTask({ step: "files" }, kind === "create" ? { status: "creating", step: "files" } : {});
                await say("[Files]");
                const src = from ?? live;
                const result = await sshExec(target, asRootBash(server.ssh_user, filesScript({
                    fromUser: src.isolated_user,
                    fromDomain: src.domain,
                    toUser: copy.isolated_user,
                    toDomain: copy.domain,
                    zeroDowntime: Number(src.zero_downtime) === 1,
                })), 2 * 3600_000);
                const out = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
                if (out) await say(out);
                if (result.code !== 0) throw new Stop("Copying the files failed. See the log.");
            }

            // 5. noindex and the password
            if (kind === "create") {
                await saveTask({ step: "nginx" }, { step: "nginx" });
                await say("[Search engines and password]");
                const problem = await StagingCopy.applyNginx(siteId, info, server, copy.domain);
                if (problem) throw new Stop(problem);
                await say(info.protect ? `Hidden from search engines, and asks for the user "${info.auth_user}" and its password.` : "Hidden from search engines.");
            }

            await saveTask({ state: "done", step: "done", finished_at: Date.now() }, kind === "create" ? { status: "ready", step: "ready", error: "" } : {});
            await say("Done.");

            // 6. the first deploy builds the copy with its environment.
            if (kind === "create") {
                const { SiteDeployer } = await import("./SiteDeployer.js");
                const queued = await SiteDeployer.enqueue(siteId, Number(copy.user_id));
                if (queued) await say(`Deployment #${queued.id} queued to build the copy with its environment.`);
            }
        } catch (err) {
            const message = err instanceof Stop ? err.message : `Something went wrong: ${err instanceof Error ? err.message : String(err)}`;
            log += `FAILED: ${message}\n`;
            await saveTask(
                { state: "failed", finished_at: Date.now(), error: message.slice(0, 500) },
                kind === "create" ? { status: "failed", error: message.slice(0, 500), log } : { log },
            ).catch(() => undefined);
        }
    },

    /** Writes the staging nginx snippet for the copy. Returns an error message, or "". */
    async applyNginx(siteId: number, info: StagingInfo, server: ServerRow, domain: string): Promise<string> {
        if (info.protect && !decrypt(info.auth_password)) {
            info.auth_password = CryptoService.encrypt(newAuthPassword());
            await Site.update(siteId, { staging_info: JSON.stringify(info) });
        }
        const htpasswd = info.protect ? htpasswdLine(info.auth_user, decrypt(info.auth_password)) : null;
        const result = await sshExec(serverTarget(server as never), asRootBash(server.ssh_user, nginxScript(domain, nginxSnippet(domain, info.protect), htpasswd)), 60_000);
        if (result.code === 0) return "";
        const out = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
        return out.split("\n").filter(Boolean).pop() || "Couldn't update nginx.";
    },

    /**
     * Drops the databases and database users made for a copy (SiteDestroyer,
     * after the site's own cleanup). Returns the problems, if any.
     */
    async dropData(copy: { id: number; server_id: number; staging_info: unknown }, server: ServerRow | null): Promise<string[]> {
        const info = readInfo(copy.staging_info);
        const problems: string[] = [];
        for (const d of info.databases) {
            const row = (await ServerDatabase.find(d.copy_id)) as DbRow | null;
            if (!row || Number(row.server_id) !== Number(copy.server_id)) continue;
            const owner = (await DbUser.find(row.db_user_id)) as DbUserRow | null;
            if (server) {
                const r = await DatabaseManager.dropDatabase(serverTarget(server as never), row.name, owner?.name ?? null, engineOf(row.engine));
                if (!r.ok) {
                    problems.push(`${row.name}: ${r.error}`);
                    continue;
                }
            }
            await ServerDatabase.delete(row.id);
        }
        for (const id of info.db_user_ids) {
            const user = (await DbUser.find(id)) as DbUserRow | null;
            if (!user || Number(user.server_id) !== Number(copy.server_id)) continue;
            const stillOwns = await ServerDatabase.where("db_user_id", user.id).exists();
            if (stillOwns) continue;
            if (server) {
                const r = await DatabaseManager.dropUser(serverTarget(server as never), user.name, engineOf(user.engine));
                if (!r.ok) {
                    problems.push(`${user.name}: ${r.error}`);
                    continue;
                }
            }
            await DbUser.delete(user.id);
        }
        return problems;
    },
};
