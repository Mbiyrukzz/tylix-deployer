/**
 * Build cache cleanup, per site.
 *
 * Builds leave caches behind that only grow: cargo's target folder (Rust
 * sites keep one across releases, in ~/.flux/<domain>/cache/cargo-target,
 * often several GB after a few dependency updates), Go's build cache, npm's
 * cache, and dated log files. Every site runs as its own Linux user, so
 * all of it is that user's and is cleaned as that user: the script can't
 * touch anything outside /home/<site user>.
 *
 * Modes:
 *   measure  sizes only
 *   trim     what auto clean does (after each deploy, and once a day):
 *            1. removes cache entries not used for max_age_days, and dated
 *               log files older than that;
 *            2. still over max_mb: incremental build data, then Go's and
 *               npm's caches, then the build caches themselves, stopping
 *               as soon as it is under the limit.
 *   all      the Clear cache button: every build cache, at once. Logs stay.
 *
 * Never removed: the release binaries (Rust sites in place keep theirs in
 * target/<profile>/, and only the build folders next to them are removed),
 * the code, shared files, .env, databases. A cleaned cache only makes the
 * next build slower. Nothing runs while the site is deploying.
 */

import { Server } from "../models/Server.js";
import { Site, type SiteAttributes } from "../models/Site.js";
import { sshExec } from "./Ssh.js";
import { serverTarget, shellScript } from "./Shell.js";
import { zdLayout } from "./ZeroDowntime.js";
import { ServerLogService } from "./ServerLogService.js";

export type CacheMode = "measure" | "trim" | "all";

export interface CachePolicy {
    autoClean: boolean;
    maxMb: number;
    maxAgeDays: number;
}

export const DEFAULT_POLICY: CachePolicy = { autoClean: true, maxMb: 5120, maxAgeDays: 14 };
export const MAX_MB_RANGE = [256, 1024 * 1024] as const;
export const AGE_RANGE = [1, 365] as const;

const RUN_TIMEOUT_MS = 10 * 60 * 1000;
/** Auto clean runs at most this often per site (the hourly sweep picks the ones due). */
const SWEEP_EVERY_MS = 24 * 60 * 60 * 1000;
/** Sites cleaned per sweep tick: the rest are picked up by the next ones. */
const SWEEP_BATCH = 25;

type CacheSite = Pick<
    SiteAttributes,
    "id" | "user_id" | "team_id" | "server_id" | "domain" | "isolated_user" | "app_directory" | "status" | "deploy_status"
> &
    Partial<Pick<SiteAttributes, "cache_auto_clean" | "cache_max_mb" | "cache_max_age_days" | "cache_size_mb" | "cache_checked_at" | "cache_cleaned_at">>;

export function policyOf(site: Partial<SiteAttributes>): CachePolicy {
    const num = (v: unknown, fallback: number) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : fallback);
    return {
        autoClean: site.cache_auto_clean === undefined || site.cache_auto_clean === null ? DEFAULT_POLICY.autoClean : Number(site.cache_auto_clean) === 1,
        maxMb: num(site.cache_max_mb, DEFAULT_POLICY.maxMb),
        maxAgeDays: num(site.cache_max_age_days, DEFAULT_POLICY.maxAgeDays),
    };
}

/** The settings form, checked. */
export function readPolicyInput(body: unknown): { policy: CachePolicy } | { errors: Record<string, string[]> } {
    const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    const errors: Record<string, string[]> = {};
    if (typeof b.auto_clean !== "boolean") errors.auto_clean = ["auto_clean must be true or false."];
    const maxMb = Number(b.max_mb);
    if (!Number.isInteger(maxMb) || maxMb < MAX_MB_RANGE[0] || maxMb > MAX_MB_RANGE[1]) {
        errors.max_mb = [`The size limit is between ${MAX_MB_RANGE[0]} MB and 1 TB.`];
    }
    const age = Number(b.max_age_days);
    if (!Number.isInteger(age) || age < AGE_RANGE[0] || age > AGE_RANGE[1]) {
        errors.max_age_days = [`Keep unused files between ${AGE_RANGE[0]} and ${AGE_RANGE[1]} days.`];
    }
    if (Object.keys(errors).length) return { errors };
    return { policy: { autoClean: b.auto_clean as boolean, maxMb, maxAgeDays: age } };
}

/**
 * Runs as the site's user. Prints FLUX_CACHE lines that parseCacheOutput
 * reads: BEFORE/AFTER <kb>, ITEM <name> <kb> (after), STEP <name>, LOGS <count>.
 */
export const CLEAN_BODY = String.raw`
set -u
H="/home/$SITE_USER"
inside() { case "$1" in "$H"/*) return 0 ;; *) return 1 ;; esac; }
kb() { if [ -e "$1" ] && inside "$1"; then du -sk "$1" 2>/dev/null | cut -f1; else echo 0; fi; }

APP="$LIVE"
if [ -n "$APP_DIR" ]; then APP="$LIVE/$APP_DIR"; fi

# Cargo target folders of a site deployed in place (the binary stays).
TARGETS=""
for t in "$APP/target" "$APP/server/target" "$APP/backend/target"; do
  if [ -d "$t" ] && [ ! -L "$t" ] && inside "$t"; then TARGETS="$TARGETS $t"; fi
done
GOCACHE_DIR="$H/.cache/go-build"
NPM_DIR="$H/.npm/_cacache"

total() {
  n=0
  for p in "$CACHE" $TARGETS "$GOCACHE_DIR" "$NPM_DIR"; do n=$((n + $(kb "$p"))); done
  echo "$n"
}
under_limit() { [ "$(total)" -le "$MAX_KB" ]; }

# Entries of a cargo target folder's build folders not used for AGE days.
age_target() {
  for prof in "$1"/*/; do
    for sub in incremental deps build .fingerprint examples; do
      [ -d "$prof$sub" ] && find "$prof$sub" -mindepth 1 -maxdepth 1 -atime +"$AGE_DAYS" -exec rm -rf {} + 2>/dev/null
    done
  done
  return 0
}
# A cargo target folder's build folders, keeping the binaries next to them.
empty_target() {
  for prof in "$1"/*/; do
    for sub in incremental deps build .fingerprint examples; do
      [ -d "$prof$sub" ] && rm -rf "$prof$sub" 2>/dev/null
    done
  done
  return 0
}
drop_incremental() {
  for t in "$CACHE/cargo-target" $TARGETS; do
    [ -d "$t" ] && find "$t" -mindepth 2 -maxdepth 2 -type d -name incremental -exec rm -rf {} + 2>/dev/null
  done
  return 0
}
drop_tool_caches() {
  [ -d "$GOCACHE_DIR" ] && rm -rf "$GOCACHE_DIR" 2>/dev/null
  [ -d "$NPM_DIR" ] && rm -rf "$NPM_DIR" 2>/dev/null
  return 0
}
drop_build_caches() {
  if [ -d "$CACHE" ] && inside "$CACHE"; then find "$CACHE" -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null; fi
  for t in $TARGETS; do empty_target "$t"; done
  return 0
}

echo "FLUX_CACHE BEFORE $(total)"

if [ "$MODE" = "trim" ]; then
  echo "FLUX_CACHE STEP age"
  [ -d "$CACHE/cargo-target" ] && age_target "$CACHE/cargo-target"
  for t in $TARGETS; do age_target "$t"; done
  [ -d "$NPM_DIR" ] && find "$NPM_DIR" -type f -atime +"$AGE_DAYS" -delete 2>/dev/null
  # Dated log files (laravel-2026-12-01.log, tylix-2026-12-01.log, x.log.1, x.log.gz).
  LOGS=0
  for d in "$APP/storage/logs" "$SHARED/storage/logs"; do
    [ -d "$d" ] && inside "$d" || continue
    n=$(find "$d" -maxdepth 1 -type f \( -name '*-[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9].log' -o -name '*.log.[0-9]*' -o -name '*.log.gz' \) -mtime +"$AGE_DAYS" -print -delete 2>/dev/null | wc -l)
    LOGS=$((LOGS + n))
  done
  echo "FLUX_CACHE LOGS $LOGS"
  if ! under_limit; then echo "FLUX_CACHE STEP incremental"; drop_incremental; fi
  if ! under_limit; then echo "FLUX_CACHE STEP tools"; drop_tool_caches; fi
  if ! under_limit; then echo "FLUX_CACHE STEP build"; drop_build_caches; fi
elif [ "$MODE" = "all" ]; then
  echo "FLUX_CACHE STEP all"
  drop_tool_caches
  drop_build_caches
fi

echo "FLUX_CACHE ITEM build $(( $(kb "$CACHE") ))"
T=0; for t in $TARGETS; do T=$((T + $(kb "$t"))); done
echo "FLUX_CACHE ITEM target $T"
echo "FLUX_CACHE ITEM go $(kb "$GOCACHE_DIR")"
echo "FLUX_CACHE ITEM npm $(kb "$NPM_DIR")"
echo "FLUX_CACHE AFTER $(total)"
`;

/** The script sent over SSH: checks the site user, then runs the body as that user. */
export function cacheScript(site: Pick<CacheSite, "isolated_user" | "domain" | "app_directory">, mode: CacheMode, policy: CachePolicy): string {
    const layout = zdLayout(site);
    const appDir = String(site.app_directory ?? "").replace(/^\/+|\/+$/g, "");
    return shellScript(
        {
            SITE_USER: site.isolated_user,
            LIVE: layout.live,
            CACHE: layout.cache,
            SHARED: layout.shared,
            APP_DIR: appDir.includes("..") ? "" : appDir,
            MODE: mode,
            MAX_KB: String(policy.maxMb * 1024),
            AGE_DAYS: String(policy.maxAgeDays),
            BODY_B64: Buffer.from(CLEAN_BODY, "utf8").toString("base64"),
        },
        `
case "$SITE_USER" in ""|root) echo "This site has no user of its own, so its caches aren't cleaned." >&2; exit 1 ;; esac
id "$SITE_USER" >/dev/null 2>&1 || { echo "The site user $SITE_USER doesn't exist on the server." >&2; exit 1; }
# A build running as the site user (a deploy that just started) uses these caches.
if [ "$MODE" != "measure" ] && pgrep -u "$SITE_USER" -f '(^|/)(cargo|rustc)( |$)|go build|npm (ci|install)|composer install|bundle install' >/dev/null 2>&1; then
  echo "FLUX_CACHE BUSY"; exit 0
fi
printf %s "$BODY_B64" | base64 -d | as_user env SITE_USER="$SITE_USER" LIVE="$LIVE" CACHE="$CACHE" SHARED="$SHARED" APP_DIR="$APP_DIR" MODE="$MODE" MAX_KB="$MAX_KB" AGE_DAYS="$AGE_DAYS" bash -s`,
    );
}

export interface CacheReport {
    beforeMb: number;
    afterMb: number;
    freedMb: number;
    items: Record<string, number>;
    steps: string[];
    logsRemoved: number;
}

const mb = (kb: number) => Math.round(kb / 1024);

/** The report, "busy" when a build was running (nothing was touched), or null if the output is unreadable. */
export function parseCacheOutput(stdout: string): CacheReport | "busy" | null {
    let before: number | null = null;
    let after: number | null = null;
    const items: Record<string, number> = {};
    const steps: string[] = [];
    let logsRemoved = 0;
    for (const line of String(stdout).split("\n")) {
        const m = /^FLUX_CACHE (BEFORE|AFTER|ITEM|STEP|LOGS) (\S+)(?: (\d+))?\s*$/.exec(line.trim());
        if (!m) continue;
        if (m[1] === "BEFORE") before = Number(m[2]);
        else if (m[1] === "AFTER") after = Number(m[2]);
        else if (m[1] === "ITEM" && m[3] !== undefined) items[m[2]] = mb(Number(m[3]));
        else if (m[1] === "STEP") steps.push(m[2]);
        else if (m[1] === "LOGS") logsRemoved = Number(m[2]) || 0;
    }
    if (/^FLUX_CACHE BUSY\s*$/m.test(String(stdout))) return "busy";
    if (before === null || after === null || !Number.isFinite(before) || !Number.isFinite(after)) return null;
    return { beforeMb: mb(before), afterMb: mb(after), freedMb: Math.max(0, mb(before - after)), items, steps, logsRemoved };
}

export class CacheBusy extends Error {}

function deploying(site: Pick<CacheSite, "deploy_status">): boolean {
    return site.deploy_status === "deploying" || site.deploy_status === "queued";
}

function sizeWords(mbValue: number): string {
    return mbValue >= 1024 ? `${(mbValue / 1024).toFixed(1)} GB` : `${mbValue} MB`;
}

/** Sites cleaned right now, so two runs never overlap on one site. */
const running = new Set<number>();
let sweeping = false;

export const SiteCache = {
    /**
     * Measures or cleans one site's caches and saves the size. Throws
     * CacheBusy while the site deploys or is already being cleaned.
     * `actorId`: who pressed the button (null: automatic).
     */
    async run(site: CacheSite, mode: CacheMode, actorId: number | null = null): Promise<CacheReport> {
        if (site.status !== "ready") throw new CacheBusy("The caches can be cleaned once the site has finished creating.");
        if (mode !== "measure" && deploying(site)) throw new CacheBusy("The site is deploying. Try again when the deploy has finished.");
        if (running.has(site.id)) throw new CacheBusy("The caches are being cleaned already.");
        running.add(site.id);
        try {
            const server = await Server.find(site.server_id);
            if (!server) throw new Error("The site's server was not found.");
            const policy = policyOf(site);
            const result = await sshExec(serverTarget(server as any), cacheScript(site, mode, policy), RUN_TIMEOUT_MS);
            const report = result.code === 0 ? parseCacheOutput(String(result.stdout ?? "")) : null;
            if (report === "busy") throw new CacheBusy("A build is running for this site. Try again when it has finished.");
            if (!report) {
                const why = String(result.stderr || result.stdout || "").trim().split("\n").pop() || "no answer";
                throw new Error(`The cache check on the server failed: ${why}`);
            }

            const now = new Date().toISOString();
            await Site.update(site.id, {
                cache_size_mb: report.afterMb,
                cache_checked_at: now,
                ...(mode === "measure" ? {} : { cache_cleaned_at: now }),
            });

            if (mode !== "measure" && (actorId !== null || report.freedMb > 0 || report.logsRemoved > 0)) {
                const freed = report.freedMb > 0 ? `freed ${sizeWords(report.freedMb)}` : "nothing to free";
                const logs = report.logsRemoved > 0 ? `, ${report.logsRemoved} old log file${report.logsRemoved === 1 ? "" : "s"} removed` : "";
                await ServerLogService.record({
                    userId: actorId ?? Number(site.user_id),
                    teamId: Number(site.team_id),
                    serverId: site.server_id,
                    event: "site.cache_cleaned",
                    level: "success",
                    message: `${site.domain}: build caches ${mode === "all" ? "cleared" : "cleaned"} (${freed}${logs}). Now ${sizeWords(report.afterMb)}.`,
                    meta: { site_id: site.id, mode, automatic: actorId === null, before_mb: report.beforeMb, after_mb: report.afterMb, steps: report.steps },
                });
            }
            return report;
        } finally {
            running.delete(site.id);
        }
    },

    /** After a successful deploy: trim, if the site cleans automatically. Never throws. */
    async afterDeploy(siteId: number): Promise<void> {
        try {
            const site = (await Site.find(siteId)) as CacheSite | null;
            if (!site || !policyOf(site).autoClean) return;
            await SiteCache.run(site, "trim");
        } catch (err) {
            if (!(err instanceof CacheBusy)) {
                console.error(`Cache cleanup after deploying site ${siteId} failed:`, err instanceof Error ? err.message : err);
            }
        }
    },

    /**
     * The hourly sweep (app/schedule.ts): trims the sites that clean
     * automatically and weren't cleaned in the last 24 hours, a batch at a
     * time, one site per server at once. Returns at once; the work runs in
     * the background, and a sweep still running skips the next tick.
     */
    sweep(): void {
        if (sweeping) return;
        sweeping = true;
        void (async () => {
            try {
                const now = Date.now();
                const rows = (await Site.query().where("status", "ready").where("cache_auto_clean", 1).get()) as CacheSite[];
                const due = rows
                    .filter((s) => !deploying(s))
                    .filter((s) => !s.cache_cleaned_at || now - Date.parse(s.cache_cleaned_at) >= SWEEP_EVERY_MS)
                    .sort((a, b) => (Date.parse(a.cache_cleaned_at ?? "") || 0) - (Date.parse(b.cache_cleaned_at ?? "") || 0))
                    .slice(0, SWEEP_BATCH);

                const byServer = new Map<number, CacheSite[]>();
                for (const site of due) byServer.set(site.server_id, [...(byServer.get(site.server_id) ?? []), site]);
                await Promise.all(
                    [...byServer.values()].map(async (sites) => {
                        for (const site of sites) {
                            try {
                                await SiteCache.run(site, "trim");
                            } catch (err) {
                                if (err instanceof CacheBusy) continue;
                                console.error(`Cache cleanup of ${site.domain} failed:`, err instanceof Error ? err.message : err);
                                // Not retried for a day: a server that is down shouldn't be asked every hour.
                                await Site.update(site.id, { cache_cleaned_at: new Date().toISOString() }).catch(() => {});
                            }
                        }
                    }),
                );
            } catch (err) {
                console.error("Cache cleanup sweep failed:", err instanceof Error ? err.message : err);
            } finally {
                sweeping = false;
            }
        })();
    },
};
