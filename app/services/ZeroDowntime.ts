/**
 * Zero-downtime deploys: the new version is prepared next to the live one,
 * checked, and only then given the traffic. The live version keeps serving
 * until that moment, so a deploy never interrupts anyone (open pages keep
 * working until they reload).
 *
 * Every site opts in (sites.zero_downtime). Off, deploys work exactly as
 * before (SiteDeployer's in-place phases).
 *
 * LAYOUT ON THE SERVER
 *
 *   /home/<user>/<domain>                -> link to the live release. Every existing path
 *                                           (terminal, commands, workers, crons, plugins,
 *                                           nginx root) keeps working through it.
 *   /home/<user>/.flux/<domain>/
 *     repo.git                           bare mirror; each deploy fetches into it
 *     releases/<release id>/             one full checkout per deploy (a normal clone on
 *                                        the branch, objects hardlinked from repo.git)
 *     shared/<path>                      uploads, storage...: linked into every release
 *     cache/                             build caches kept across releases (cargo, bundler)
 *     meta/                              asset lists used to keep old hashed files around
 *     run-blue.sh, run-green.sh          what each app instance runs
 *
 * Two releases are kept: the live one and the previous one (instant rollback).
 *
 * APPS THAT RUN A PROCESS (node, tylix, next, nuxt, python, go, rust, java, ruby,
 * .NET, the MERN API): blue-green. Each site has two systemd units,
 * app-<user>-blue and app-<user>-green, each pinned to its own release folder
 * and its own port. nginx reaches the app through `upstream flux_<user>`,
 * defined in /etc/nginx/conf.d/flux-upstream-<user>.conf. A deploy:
 *
 *   1. builds the new release (the live one is never touched)
 *   2. starts the idle slot on a free port and health-checks it
 *   3. points the upstream file at it, `nginx -t`, graceful reload, then checks
 *      a request through nginx (and switches back if that fails)
 *   4. moves the site folder link to the new release
 *   5. lets the previous instance finish its requests, then stops it
 *
 * If anything fails before step 3, the live version was never touched: the
 * new instance is stopped, its port freed and its release deleted.
 *
 * PHP, LARAVEL, STATIC SITES: no process to swap. The release is built aside and
 * the site folder link is swapped atomically (rename(2)). nginx passes
 * $realpath_root to PHP, so OPcache picks up the new files with no PHP-FPM reload
 * (a reload would cut requests in flight). Laravel no longer goes into
 * maintenance mode.
 *
 * PORTS belong to instances (site_instances), not sites: UNIQUE(server_id, port)
 * means two Flux apps never get the same port, and a port that turns out to be
 * held by something outside Flux is skipped and another one tried. The real
 * proof is the health check: the process listening on the port must be in the
 * slot's own systemd cgroup.
 *
 * NOT SUPPORTED (the toggle refuses): docker sites, WordPress, imported sites,
 * sites without a repository.
 */

import { Site } from "../models/Site.js";
import { Server } from "../models/Server.js";
import { SiteInstance } from "../models/SiteInstance.js";
import { Deployment } from "../models/Deployment.js";
import { sshExec } from "./Ssh.js";
import { shellScript, serverTarget, UNIT_PORTS_FN } from "./Shell.js";
import { getType, isAppRuntime } from "./SiteTypes.js";
import { appUnitScript } from "./SiteProvisioner.js";
import { teamIdOfRow } from "./TeamScope.js";
import { ENV_WRITE_FN } from "./EnvFile.js";
import { ERROR_PAGE_FN } from "./ErrorPages.js";

export const ZD_KEEP_RELEASES = 2;
export const ZD_DEFAULT_DRAIN = 30;
export const ZD_MAX_DRAIN = 600;
export const ZD_HEALTH_SECS = 120;

const PORT_MIN = Math.max(1024, Number(process.env.TYLIX_APP_PORT_MIN) || 3100);
const PORT_MAX = Math.min(65535, Math.max(PORT_MIN, Number(process.env.TYLIX_APP_PORT_MAX) || 3999));

const s = (value: unknown) => String(value ?? "");

export type Slot = "blue" | "green";

export interface ZdSite {
    id: number;
    user_id: number;
    team_id: number | null;
    server_id: number;
    source_control_id: number;
    type: string;
    domain: string;
    isolated_user: string;
    php_version: string;
    port: number;
    repository: string;
    branch: string;
    web_directory: string;
    app_directory: string;
    backend_directory: string;
    build_command: string;
    start_command: string;
    deploy_script: string;
    ssl_mode?: string;
    origin?: string;
    status?: string;
    zero_downtime?: number;
    zd_health_path?: string;
    zd_drain_seconds?: number;
    zd_shared_paths?: string | null;
    zd_active_slot?: string | null;
    zd_active_release?: string | null;
    [key: string]: unknown;
}

// =====================================================================
// What a site supports, and its settings
// =====================================================================

const runtimeOf = (site: { type: string }) => getType(site.type)?.runtime ?? "static";

/** True when the app runs as a process behind nginx (blue-green); false for PHP and static (link swap). */
export function usesSlots(site: { type: string }): boolean {
    const runtime = runtimeOf(site);
    return isAppRuntime(runtime) && runtime !== "docker";
}

export function isZeroDowntime(site: { zero_downtime?: unknown }): boolean {
    return Number(site.zero_downtime) === 1;
}

/** Whether zero-downtime deploys can be turned on for this site, and if not, why. */
export function zdSupport(site: ZdSite): { ok: boolean; reason: string } {
    const runtime = runtimeOf(site);
    if (runtime === "docker") {
        return { ok: false, reason: "Docker sites aren't supported yet: their deploy already builds the image before replacing the container." };
    }
    if (site.type === "wordpress") return { ok: false, reason: "WordPress sites aren't deployed from a repository." };
    if (s(site.origin) === "import") {
        return { ok: false, reason: "Imported sites keep the folder layout they came with, so zero-downtime deploys aren't available for them." };
    }
    if (getType(site.type)?.usesRepository === false || Number(site.source_control_id) === 0 || s(site.repository) === "") {
        return { ok: false, reason: "The site has no repository to build releases from." };
    }
    if (usesSlots(site)) {
        if (s(site.start_command).trim() === "") return { ok: false, reason: "The site has no start command, so there is no app to run." };
        if (!(Number(site.port) > 0)) return { ok: false, reason: "The site has no app port." };
    }
    return { ok: true, reason: "" };
}

export const upstreamName = (user: string) => `flux_${user}`;
export const upstreamFile = (user: string) => `/etc/nginx/conf.d/flux-upstream-${user}.conf`;

/**
 * Where nginx sends app requests: the switchable upstream when zero-downtime
 * deploys are on, the app's own port otherwise. Every nginx template uses this
 * (provisioning, HTTPS, plugins), so a rewritten vhost keeps the switch working.
 */
export function appProxyUrl(site: { isolated_user: string; port?: unknown; zero_downtime?: unknown }): string {
    return isZeroDowntime(site) ? `http://${upstreamName(site.isolated_user)}` : `http://127.0.0.1:${Number(site.port)}`;
}

/** Paths that live outside the releases and are shared by all of them. */
const SHARED_DEFAULTS: Record<string, string[]> = {
    laravel: ["storage"],
    // Laravel for Rust and Laravel-style Go apps keep uploads and logs in storage/ too.
    "laravel-go": ["storage"],
    "laravel-rust": ["storage"],
    tylix: ["storage"],
    "tylix-rust": ["storage"],
    "tylix-go": ["storage"],
    // laravel-rust follows Laravel's layout: local disk uploads and logs live in
    // storage/. Harmless for other Rust apps: an empty shared folder is linked.
    rust: ["storage"],
    django: ["media"],
};

export function defaultSharedPaths(type: string): string[] {
    return [...(SHARED_DEFAULTS[type] ?? [])];
}

export function sharedPathsOf(site: ZdSite): string[] {
    const raw = site.zd_shared_paths;
    if (raw === null || raw === undefined || s(raw) === "") return defaultSharedPaths(site.type);
    try {
        const value = JSON.parse(s(raw));
        return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && SHARED_PATH_RE.test(v)) : [];
    } catch {
        return defaultSharedPaths(site.type);
    }
}

const SHARED_PATH_RE = /^(?!\/)(?!.*(^|\/)\.\.?(\/|$))(?!\.git(\/|$))[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

/** Validates the shared paths typed in the settings (one per line). */
export function parseSharedPaths(input: unknown): { paths: string[]; error: string } {
    const lines = (Array.isArray(input) ? input.map(s) : s(input).split(/\r?\n/))
        .map((l) => l.trim().replace(/\/+$/, ""))
        .filter(Boolean);
    const unique = [...new Set(lines)];
    if (unique.length > 20) return { paths: [], error: "Use at most 20 shared paths." };
    for (const p of unique) {
        if (p.length > 200 || !SHARED_PATH_RE.test(p)) {
            return {
                paths: [],
                error: `"${p}" isn't a valid shared path. Use a path inside the repository, like storage or public/uploads (no .., no leading /).`,
            };
        }
    }
    return { paths: unique, error: "" };
}

export function healthPathOf(site: ZdSite): string {
    const p = s(site.zd_health_path).trim();
    return HEALTH_PATH_RE.test(p) ? p : "/";
}

const HEALTH_PATH_RE = /^\/[A-Za-z0-9._~\-\/?=&%+]{0,254}$/;

export function parseHealthPath(input: unknown): { path: string; error: string } {
    const p = s(input).trim() || "/";
    if (!HEALTH_PATH_RE.test(p)) {
        return { path: "", error: "The health check path must start with / and contain no spaces or quotes, like / or /health." };
    }
    return { path: p, error: "" };
}

export function drainSecondsOf(site: ZdSite): number {
    const n = Math.floor(Number(site.zd_drain_seconds));
    if (!Number.isFinite(n)) return ZD_DEFAULT_DRAIN;
    return Math.min(ZD_MAX_DRAIN, Math.max(0, n));
}

/**
 * Build output folders whose hashed files are copied from the previous
 * release into the new one. A page opened before the deploy asks for its old
 * chunk names (lazy-loaded routes, CSS); without this they would 404 until
 * the visitor reloads. "@docroot" is the folder nginx serves for static sites.
 */
export function assetDirsOf(site: ZdSite): string[] {
    const runtime = runtimeOf(site);
    const app = s(site.app_directory).replace(/\/+$/, "");
    const inApp = (p: string) => (app ? `${app}/${p}` : p);

    if (site.type === "nextjs") return [inApp(".next/static")];
    if (site.type === "nuxt") return [inApp(".output/public/_nuxt")];
    if (site.type === "laravel") return ["public/build"];
    // Their Vite frontend builds into public/build as well (skipped when absent).
    if (site.type === "laravel-go" || site.type === "laravel-rust") return [inApp("public/build")];
    if (runtime === "mern") return ["@docroot"];
    if (runtime === "static" && s(site.build_command).trim() !== "") return ["@docroot"];
    return [];
}

/** Problems a custom deployment script would cause once the site deploys into releases. */
export function scriptWarnings(site: ZdSite): string[] {
    const script = s(site.deploy_script);
    if (script.trim() === "") return [];

    const out: string[] = [];
    const live = `/home/${site.isolated_user}/${site.domain}`;

    if (/\bgit\s+(pull|fetch|reset|checkout|merge)\b/.test(script)) {
        out.push("Your deployment script runs git. Flux now checks out the code into a new release folder before the script runs, so remove the git commands.");
    }
    if (script.includes(live)) {
        out.push(`Your deployment script uses ${live}, which is the live release. Use $SITE_ROOT (the new release) instead, or the live site changes before the switch.`);
    }
    if (/artisan\s+(down|up)\b/.test(script)) {
        out.push("Your deployment script puts Laravel in maintenance mode. That isn't needed any more: the previous release keeps serving until the new one is ready.");
    }
    if (/\b(systemctl|pm2|supervisorctl)\b[^\n]*\b(restart|reload|start)\b/.test(script)) {
        out.push("Your deployment script restarts services. Flux starts the new version itself and switches to it once it is healthy.");
    }
    return out;
}

// =====================================================================
// Paths and the variables every script gets
// =====================================================================

export function zdLayout(site: { isolated_user: string; domain: string }) {
    const home = `/home/${site.isolated_user}`;
    const base = `${home}/.flux/${site.domain}`;
    return {
        live: `${home}/${site.domain}`,
        base,
        releases: `${base}/releases`,
        shared: `${base}/shared`,
        meta: `${base}/meta`,
        repo: `${base}/repo.git`,
        cache: `${base}/cache`,
        upstreamFile: upstreamFile(site.isolated_user),
        vhost: `/etc/nginx/sites-available/${site.domain}.conf`,
    };
}

export function zdVars(site: ZdSite): Record<string, string> {
    const l = zdLayout(site);
    return {
        SITE_USER: site.isolated_user,
        DOMAIN: site.domain,
        LIVE: l.live,
        BASE: l.base,
        RELEASES: l.releases,
        SHARED: l.shared,
        META: l.meta,
        REPO: l.repo,
        CACHE: l.cache,
        UPSTREAM_FILE: l.upstreamFile,
        UPSTREAM_NAME: upstreamName(site.isolated_user),
        VHOST: l.vhost,
        NGINX_DIR: "/etc/nginx",
        APP_DIR: s(site.app_directory),
        BACKEND_DIR: s(site.backend_directory),
        WEB_DIR: s(site.web_directory),
        BRANCH: s(site.branch),
        PHP_VERSION: s(site.php_version),
        LEGACY_PORT: String(Number(site.port) || 0),
        HEALTH_PATH: healthPathOf(site),
        HEALTH_SECS: String(ZD_HEALTH_SECS),
        PROTO: s(site.ssl_mode) && s(site.ssl_mode) !== "none" ? "https" : "http",
    };
}

/** Release folder names sort by time and never collide (the deployment id is unique). */
export function releaseIdFor(deploymentId: number, at = new Date()): string {
    const p = (n: number) => String(n).padStart(2, "0");
    const stamp = `${at.getUTCFullYear()}${p(at.getUTCMonth() + 1)}${p(at.getUTCDate())}-${p(at.getUTCHours())}${p(at.getUTCMinutes())}${p(at.getUTCSeconds())}`;
    return `${stamp}-${deploymentId}`;
}

/** Reads "TYLIX_<NAME> value" marker lines a script printed (they are kept out of the visible log). */
export function readMarker(stdout: string, name: string): string {
    const prefix = `TYLIX_${name} `;
    let found = "";
    for (const line of stdout.split("\n")) {
        const t = line.trim();
        if (t.startsWith(prefix)) found = t.slice(prefix.length).trim();
    }
    return found;
}

// =====================================================================
// Bash. Plain bash, values come in as variables (see zdVars).
// =====================================================================

/** health_wait UNIT PORT: 0 when healthy, 75 when the port belongs to another process, 1 otherwise. */
const HEALTH_FN = String.raw`
${UNIT_PORTS_FN}
health_wait() {
  H_UNIT="$1"; H_PORT="$2"; H_OK=0; H_CODE="no answer"
  H_END=$(( $(date +%s) + HEALTH_SECS ))
  H_CURL=0
  if command -v curl >/dev/null 2>&1; then H_CURL=1; else echo "curl isn't installed, so the check only waits for the app to listen on its port."; fi
  while [ "$(date +%s)" -lt "$H_END" ]; do
    H_STATE="$($SUDO systemctl is-active "$H_UNIT" 2>/dev/null || true)"
    if [ "$H_STATE" = "failed" ] || [ "$H_STATE" = "inactive" ]; then
      echo "The app exited while starting." >&2
      return 1
    fi
    H_RESTARTS="$($SUDO systemctl show -p NRestarts --value "$H_UNIT" 2>/dev/null || echo 0)"
    case "$H_RESTARTS" in ''|*[!0-9]*) H_RESTARTS=0 ;; esac
    if [ "$H_RESTARTS" -ge 3 ]; then
      echo "The app keeps crashing on start (restarted $H_RESTARTS times)." >&2
      return 1
    fi
    H_PID="$($SUDO ss -ltnpH "sport = :$H_PORT" 2>/dev/null | grep -o 'pid=[0-9]*' | head -n 1 | cut -d= -f2 || true)"
    if [ -n "$H_PID" ]; then
      if ! $SUDO grep -q "/$H_UNIT.service" "/proc/$H_PID/cgroup" 2>/dev/null; then
        echo "Port $H_PORT is held by another process ($(ps -o args= -p "$H_PID" 2>/dev/null | cut -c1-100 || true)), not by $H_UNIT." >&2
        return 75
      fi
      if [ "$H_CURL" = "1" ]; then
        H_CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -H "Host: $DOMAIN" -H "X-Forwarded-Host: $DOMAIN" -H "X-Forwarded-Proto: $PROTO" "http://127.0.0.1:$H_PORT$HEALTH_PATH" 2>/dev/null || true)"
        case "$H_CODE" in
          [234][0-9][0-9]) H_OK=$((H_OK + 1)) ;;
          *) H_OK=0 ;;
        esac
      else
        H_OK=$((H_OK + 1))
      fi
      if [ "$H_OK" -ge 3 ]; then
        echo "Health check passed: GET $HEALTH_PATH answered $H_CODE on port $H_PORT."
        return 0
      fi
    fi
    sleep 1
  done
  echo "No healthy answer within $HEALTH_SECS seconds (last answer to GET $HEALTH_PATH on port $H_PORT: $H_CODE)." >&2
  H_ELSEWHERE="$(unit_ports "$H_UNIT")"
  if [ -n "$H_ELSEWHERE" ]; then
    echo "The app listens on $H_ELSEWHERE instead of port $H_PORT. Each version gets its own port in the PORT environment variable, so the app must read PORT (or take it in the start command, for example: your-app serve --port \$PORT). A fixed port in .env, like SERVER_PORT, doesn't work with zero-downtime deploys." >&2
  fi
  return 1
}
`;

/** write_upstream PORT: replaces the upstream file atomically (mv within /etc/nginx). */
const UPSTREAM_FN = String.raw`
write_upstream() {
  W_TMP="$NGINX_DIR/.flux-upstream-$SITE_USER.tmp"
  printf '# Managed by Tylix Flux: the live instance of %s (zero-downtime deploys).\nupstream %s {\n    server 127.0.0.1:%s;\n}\n' "$DOMAIN" "$UPSTREAM_NAME" "$1" | $SUDO tee "$W_TMP" >/dev/null
  $SUDO mv -f "$W_TMP" "$UPSTREAM_FILE"
}
`;

/** Turns zero-downtime on for a site: folders, the upstream file, and the nginx files pointed at it. */
const ENABLE = String.raw`
[ -e "$LIVE" ] || { echo "The site folder $LIVE doesn't exist on the server." >&2; exit 1; }
SRC="$(readlink -f "$LIVE")"
[ -d "$SRC/.git" ] || { echo "$LIVE isn't a git checkout, so Flux can't build releases from it." >&2; exit 1; }
[ -f "$VHOST" ] || { echo "The nginx config $VHOST was not found." >&2; exit 1; }
as_user mkdir -p "$RELEASES" "$SHARED" "$META" "$CACHE"

FILES="$VHOST"
for f in "$NGINX_DIR/tylix-plugins/$DOMAIN"/*.conf; do
  if [ -f "$f" ]; then FILES="$FILES $f"; fi
done
for f in $FILES; do $SUDO cp -p "$f" "$f.flux-bak"; done
UP_NEW=0
restore() {
  for f in $FILES; do
    if [ -f "$f.flux-bak" ]; then $SUDO mv -f "$f.flux-bak" "$f"; fi
  done
  if [ "$UP_NEW" = "1" ]; then $SUDO rm -f "$UPSTREAM_FILE"; fi
}

if [ "$SLOTS" = "1" ]; then
  if ! grep -q "proxy_pass http://$UPSTREAM_NAME;" "$VHOST"; then
    if ! grep -Eq "proxy_pass http://(127\.0\.0\.1|localhost):$LEGACY_PORT;" "$VHOST"; then
      restore
      echo "The nginx config for $DOMAIN doesn't send requests to http://127.0.0.1:$LEGACY_PORT, so Flux can't switch traffic between versions. In the site's nginx settings, set the app's proxy_pass to http://127.0.0.1:$LEGACY_PORT; and try again." >&2
      exit 3
    fi
  fi
  if [ ! -f "$UPSTREAM_FILE" ]; then
    write_upstream "$LEGACY_PORT"
    UP_NEW=1
    echo "Created $UPSTREAM_FILE (still pointing at port $LEGACY_PORT: nothing changes until the next deploy)"
  fi
  for f in $FILES; do
    $SUDO sed -i -E "s#proxy_pass http://(127\.0\.0\.1|localhost):$LEGACY_PORT;#proxy_pass http://$UPSTREAM_NAME;#g" "$f"
  done
fi

if [ "$PHP" = "1" ] && ! grep -q 'realpath_root' "$VHOST"; then
  $SUDO sed -i 's#^\([[:space:]]*\)include snippets/fastcgi-php.conf;#&\n\1fastcgi_param SCRIPT_FILENAME $realpath_root$fastcgi_script_name;\n\1fastcgi_param DOCUMENT_ROOT $realpath_root;#' "$VHOST"
  echo "PHP now gets the resolved release path, so OPcache picks up each release without a PHP-FPM reload"
fi

if ! OUT="$($SUDO nginx -t 2>&1)"; then
  echo "$OUT" >&2
  restore
  echo "nginx rejected the change, so nothing was modified." >&2
  exit 1
fi
$SUDO systemctl reload nginx
for f in $FILES; do $SUDO rm -f "$f.flux-bak"; done
echo "Zero-downtime deploys are ready for $DOMAIN. The next deploy builds the first release."
`;

/**
 * Turns it off. App sites go back to the classic app-<user> service on the
 * site's own port (started and checked before it gets traffic, so this is
 * zero-downtime too). The site folder stays a link to the live release, which
 * is a normal git clone on the branch, so in-place deploys (git pull) just work.
 * Shared files stay where they are (the release links to them).
 */
function disableScript(site: ZdSite): string {
    return String.raw`
SRC="$(readlink -f "$LIVE")"
${HEALTH_FN}
${UPSTREAM_FN}
if [ "$SLOTS" = "1" ]; then
  CLASSIC="app-$SITE_USER"
  HOLDER="$($SUDO ss -ltnpH "sport = :$LEGACY_PORT" 2>/dev/null | grep -o 'pid=[0-9]*' | head -n 1 | cut -d= -f2 || true)"
  if [ -n "$HOLDER" ] && ! $SUDO grep -q "/$CLASSIC.service" "/proc/$HOLDER/cgroup" 2>/dev/null; then
    echo "Port $LEGACY_PORT is in use by $(ps -o args= -p "$HOLDER" 2>/dev/null | cut -c1-100 || true), so the app can't move back to it. Zero-downtime deploys stay on." >&2
    exit 1
  fi
  if [ -z "$HOLDER" ]; then
    SITE_ROOT="$LIVE"
    PORT="$LEGACY_PORT"
${appUnitScript(site)}
    echo "Starting $CLASSIC on port $LEGACY_PORT from the live release"
    $SUDO systemctl restart "$CLASSIC"
    RC=0
    health_wait "$CLASSIC" "$LEGACY_PORT" || RC=$?
    if [ "$RC" != "0" ]; then
      $SUDO journalctl -u "$CLASSIC" -n 25 --no-pager || true
      $SUDO systemctl disable --now "$CLASSIC" >/dev/null 2>&1 || true
      echo "The app didn't start as a classic service, so zero-downtime deploys stay on and nothing changed for visitors." >&2
      exit 1
    fi
  fi

  if [ -f "$UPSTREAM_FILE" ]; then
    write_upstream "$LEGACY_PORT"
    if ! OUT="$($SUDO nginx -t 2>&1)"; then echo "$OUT" >&2; exit 1; fi
    $SUDO systemctl reload nginx
    echo "Traffic moved to $CLASSIC"
  fi

  FILES="$VHOST"
  for f in "$NGINX_DIR/tylix-plugins/$DOMAIN"/*.conf; do
    if [ -f "$f" ]; then FILES="$FILES $f"; fi
  done
  for f in $FILES; do
    $SUDO cp -p "$f" "$f.flux-bak"
    $SUDO sed -i "s#proxy_pass http://$UPSTREAM_NAME;#proxy_pass http://127.0.0.1:$LEGACY_PORT;#g" "$f"
  done
  if ! OUT="$($SUDO nginx -t 2>&1)"; then
    for f in $FILES; do $SUDO mv -f "$f.flux-bak" "$f"; done
    echo "$OUT" >&2
    echo "nginx rejected the change. Traffic already runs through $CLASSIC; the nginx files still use the upstream." >&2
    exit 1
  fi
  $SUDO systemctl reload nginx
  for f in $FILES; do $SUDO rm -f "$f.flux-bak"; done
  $SUDO rm -f "$UPSTREAM_FILE"
  $SUDO nginx -t >/dev/null 2>&1 && $SUDO systemctl reload nginx

  # The blue/green instances stop after the drain time, from a detached job,
  # so this also works when the site is the deployer itself.
  STOP=""
  for SL in blue green; do
    U="app-$SITE_USER-$SL"
    if [ -f "/etc/systemd/system/$U.service" ]; then
      STOP="$STOP systemctl disable --now $U >/dev/null 2>&1; rm -f /etc/systemd/system/$U.service; rm -rf /etc/systemd/system/$U.service.d; rm -f $BASE/run-$SL.sh;"
    fi
  done
  if [ -n "$STOP" ]; then
    $SUDO systemd-run --quiet --collect --on-active="$DRAIN" /bin/sh -c "$STOP systemctl daemon-reload"
    echo "The blue/green instances stop in $DRAIN seconds, once they have finished their requests."
  fi
fi

for d in "$RELEASES"/*; do
  if [ -d "$d" ] && [ "$d" != "$SRC" ]; then
    $SUDO rm -rf --one-file-system "$d"
    echo "Removed release $(basename "$d")"
  fi
done
$SUDO rm -rf "$META"
echo "Zero-downtime deploys are off. $LIVE still points at the live release; deploys now update it in place."
`;
}

/**
 * Fetches into the mirror and checks the branch out into a new release folder.
 * Prints TYLIX_COMMIT, TYLIX_COMMIT_MSG, TYLIX_PREVIOUS (folder serving now)
 * and TYLIX_UPSTREAM (port nginx sends traffic to now).
 */
const PREPARE = String.raw`
[ -e "$LIVE" ] || { echo "The site folder $LIVE is missing." >&2; exit 1; }
as_user mkdir -p "$RELEASES" "$SHARED" "$META" "$CACHE"
PREV="$(readlink -f "$LIVE")"
AUTH="$(printf '%s:%s' "$GIT_USER" "$GIT_TOKEN" | base64 -w0)"
gitauth() {
  as_user env GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraHeader "GIT_CONFIG_VALUE_0=Authorization: Basic $AUTH" git "$@"
}

if [ ! -d "$REPO" ]; then
  if [ -d "$PREV/.git" ]; then
    echo "Creating the local mirror from the current checkout (first zero-downtime deploy)"
    as_user git clone --quiet --bare "$PREV" "$REPO"
  else
    as_user git init --quiet --bare "$REPO"
  fi
  as_user git -C "$REPO" remote remove origin >/dev/null 2>&1 || true
  as_user git -C "$REPO" remote add origin "$PUBLIC_URL"
fi
as_user git -C "$REPO" remote set-url origin "$PUBLIC_URL"

echo "Fetching $BRANCH"
gitauth -C "$REPO" fetch --quiet --prune origin "+refs/heads/$BRANCH:refs/heads/$BRANCH"
SHA="$(as_user git -C "$REPO" rev-parse "refs/heads/$BRANCH")"

if [ -e "$RELEASE" ]; then $SUDO rm -rf --one-file-system "$RELEASE"; fi
as_user git clone --quiet --branch "$BRANCH" "$REPO" "$RELEASE"
as_user git -C "$RELEASE" remote set-url origin "$PUBLIC_URL"
echo "Release $RELEASE_ID: $(as_user git -C "$RELEASE" log -1 --format='%h %s' | cut -c1-120)"

echo "TYLIX_COMMIT $SHA"
echo "TYLIX_COMMIT_MSG $(as_user git -C "$RELEASE" log -1 --format=%s | base64 -w0)"
echo "TYLIX_PREVIOUS $PREV"
if [ -f "$UPSTREAM_FILE" ]; then
  echo "TYLIX_UPSTREAM $(grep -oE '127\.0\.0\.1:[0-9]+' "$UPSTREAM_FILE" | head -n 1 | cut -d: -f2)"
fi
`;

/** A rollback: checks the release still exists and reports what serves now. */
const ROLLBACK_CHECK = String.raw`
[ -d "$RELEASE" ] || { echo "Release $RELEASE_ID is no longer on the server, so there is nothing to roll back to." >&2; exit 1; }
PREV="$(readlink -f "$LIVE")"
if [ "$PREV" = "$RELEASE" ]; then echo "Release $RELEASE_ID is already live." >&2; exit 1; fi
echo "Rolling back to release $RELEASE_ID ($(as_user git -C "$RELEASE" log -1 --format='%h %s' 2>/dev/null | cut -c1-120 || true))"
echo "TYLIX_PREVIOUS $PREV"
if [ -f "$UPSTREAM_FILE" ]; then
  echo "TYLIX_UPSTREAM $(grep -oE '127\.0\.0\.1:[0-9]+' "$UPSTREAM_FILE" | head -n 1 | cut -d: -f2)"
fi
`;

/**
 * Links the shared paths into the new release and writes its .env.
 *
 * First time a path is shared, the live site's own copy is MOVED into shared/
 * (same disk: an instant rename) and a link is left behind, so the running
 * version keeps writing to the very same files. Nothing written during the
 * deploy is lost.
 *
 * .env is per release: the one saved in Flux plus the lines added to the live
 * release's .env on the server (see EnvFile.ts), or else a copy of the live
 * one. A rollback then brings back the exact environment that release ran with.
 */
const LINK = String.raw`
cd "$RELEASE"
while IFS= read -r P; do
  [ -n "$P" ] || continue
  S="$SHARED/$P"; R="$RELEASE/$P"; L="$PREV/$P"
  if [ ! -e "$S" ] && [ ! -L "$S" ]; then
    as_user mkdir -p "$(dirname "$S")"
    if [ -e "$L" ] && [ ! -L "$L" ]; then
      as_user mv "$L" "$S"
      as_user ln -s "$S" "$L"
      echo "Moved $P into the shared folder (the live site now uses it through a link)"
    elif [ -e "$R" ]; then
      as_user cp -a "$R" "$S"
      echo "Created the shared $P from the repository's copy"
    else
      as_user mkdir -p "$S"
      echo "Created the shared folder $P"
    fi
  fi
  $SUDO rm -rf --one-file-system "$R"
  as_user mkdir -p "$(dirname "$R")"
  as_user ln -s "$S" "$R"
  echo "Linked $P"
done <<< "$SHARED_PATHS"

if [ -n "$ENV_REL" ]; then
  E="$RELEASE/$ENV_REL"
  as_user mkdir -p "$(dirname "$E")"
  if [ -z "$ENV_B64" ] && [ -e "$E" ]; then
    echo "Using the $ENV_REL from the repository (no environment is saved in Flux)"
  else
    flux_write_env "$E" "$PREV/$ENV_REL"
  fi
fi
`;

/**
 * Runs as the site user after the build. Copies hashed asset files of the
 * previous release that the new build doesn't have, so pages opened before
 * the switch can still load their chunks. Each release records what IT built
 * (meta/<release>.<dir>.list) and only those files are carried, so old files
 * never pile up beyond one release back.
 */
export const CARRY_ASSETS = String.raw`
set -eu
PREV_ID="$(basename "$PREVIOUS_DIR")"
for A in $ASSET_DIRS; do
  if [ "$A" = "@docroot" ]; then
    A=""
    if [ -n "$WEB_DIR" ]; then
      A="$WEB_DIR"
    else
      W="$APP_DIR"
      for c in dist build; do
        B="$c"; if [ -n "$W" ]; then B="$W/$c"; fi
        F="$(find "$RELEASE_DIR/$B" -maxdepth 4 -name index.html 2>/dev/null | head -n 1 || true)"
        if [ -n "$F" ]; then A="$(realpath --relative-to="$RELEASE_DIR" "$(dirname "$F")")"; break; fi
      done
    fi
    [ -n "$A" ] || continue
  fi
  NEW="$RELEASE_DIR/$A"; OLD="$PREVIOUS_DIR/$A"
  [ -d "$NEW" ] || continue
  KEY="$(printf %s "$A" | tr '/' '_')"
  ( cd "$NEW" && find . -type f ! -name '*.html' -printf '%P\n' ) > "$FLUX_META/$RELEASE_ID.$KEY.list"
  [ -d "$OLD" ] || continue
  if [ -f "$FLUX_META/$PREV_ID.$KEY.list" ]; then
    LIST="$(cat "$FLUX_META/$PREV_ID.$KEY.list")"
  else
    LIST="$(cd "$OLD" && find . -type f ! -name '*.html' -printf '%P\n')"
  fi
  N=0
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    [ -e "$NEW/$f" ] && continue
    [ -f "$OLD/$f" ] || continue
    mkdir -p "$(dirname "$NEW/$f")"
    cp -p "$OLD/$f" "$NEW/$f"
    N=$((N + 1))
  done <<< "$LIST"
  if [ "$N" -gt 0 ]; then echo "Kept $N file(s) of the previous build in $A, so pages that are already open can still load them."; fi
done
`;

/** Prints TYLIX_MEM <MemAvailable kB> <bytes the live instance uses, 0 if unknown>. */
const MEMORY = String.raw`
AVAIL="$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo 2>/dev/null || echo 0)"
CUR="$($SUDO systemctl show -p MemoryCurrent --value "$LIVE_UNIT" 2>/dev/null || true)"
case "$CUR" in ''|*[!0-9]*) CUR=0 ;; esac
echo "TYLIX_MEM $AVAIL $CUR"
`;

/**
 * Starts the idle slot on its port from the new release and waits until it is
 * healthy. Exit 75: the port belongs to someone else (the runner picks another).
 * STOP_FIRST (low memory fallback): the live instance is stopped first, and
 * started again if the new one isn't healthy.
 */
function startScript(site: ZdSite): string {
    return String.raw`
${HEALTH_FN}
SLOT_UNIT="app-$SITE_USER-$SLOT"
SLOT_RUNNER="$BASE/run-$SLOT.sh"
$SUDO systemctl stop "$SLOT_UNIT" >/dev/null 2>&1 || true
if [ -n "$STALE_UNIT" ] && [ -f "/etc/systemd/system/$STALE_UNIT.service" ]; then
  echo "Stopping $STALE_UNIT, left over from an interrupted deploy (it gets no traffic)."
  $SUDO systemctl disable --now "$STALE_UNIT" >/dev/null 2>&1 || true
fi
P="$($SUDO ss -ltnpH "sport = :$SLOT_PORT" 2>/dev/null | grep -o 'pid=[0-9]*' | head -n 1 | cut -d= -f2 || true)"
if $SUDO ss -ltnH "sport = :$SLOT_PORT" 2>/dev/null | grep -q .; then
  echo "Port $SLOT_PORT is already in use on the server$(if [ -n "$P" ]; then echo " by $(ps -o args= -p "$P" 2>/dev/null | cut -c1-100 || true)"; fi)."
  exit 75
fi

if [ -n "$STOP_FIRST" ]; then
  echo "WARNING: not enough free memory to run both versions at once, so the live version stops first. Visitors get errors until the new version is up (it is already built, so this is short)."
  $SUDO systemctl stop "$STOP_FIRST" || true
fi

SITE_ROOT="$RELEASE"
PORT="$SLOT_PORT"
${appUnitScript(site, {
    unit: "$SLOT_UNIT",
    runner: "$SLOT_RUNNER",
    extra: "Environment=FLUX_SLOT=$SLOT\nEnvironment=FLUX_RELEASE=$RELEASE_ID\nTimeoutStopSec=30",
})}
DROP_SRC="/etc/systemd/system/app-$SITE_USER.service.d"
$SUDO rm -rf "/etc/systemd/system/$SLOT_UNIT.service.d"
if [ -d "$DROP_SRC" ]; then
  $SUDO cp -a "$DROP_SRC" "/etc/systemd/system/$SLOT_UNIT.service.d"
  $SUDO systemctl daemon-reload
fi

echo "Starting $SLOT_UNIT (release $RELEASE_ID) on port $SLOT_PORT"
$SUDO systemctl start "$SLOT_UNIT"
RC=0
health_wait "$SLOT_UNIT" "$SLOT_PORT" || RC=$?
if [ "$RC" != "0" ]; then
  echo "--- last log lines of the new version"
  $SUDO journalctl -u "$SLOT_UNIT" -n 30 --no-pager || true
  $SUDO systemctl disable --now "$SLOT_UNIT" >/dev/null 2>&1 || true
  if [ -n "$STOP_FIRST" ]; then
    echo "Starting the previous version again."
    $SUDO systemctl start "$STOP_FIRST" || true
  fi
  if [ "$RC" = "75" ]; then exit 75; fi
  echo "The new version isn't healthy, so traffic stays on the previous version. Check the start command and the health check path, and that the app listens on the PORT variable." >&2
  exit 1
fi
`;
}

/**
 * Makes the new release live: moves the site folder link, then (apps) points
 * the upstream at the new instance, tests and reloads nginx, and checks a
 * request through nginx. Any failure puts both back and exits non-zero, so
 * after a failure the previous version is always the one serving.
 */
const SWITCH = String.raw`
${UPSTREAM_FN}
OLD_TARGET="$(readlink -f "$LIVE")"
WAS_DIR=0
activate() {
  if [ -L "$LIVE" ]; then
    as_user ln -sfn "$RELEASE" "$LIVE.flux-next"
    as_user mv -T "$LIVE.flux-next" "$LIVE"
  else
    WAS_DIR=1
    LEG="$RELEASES/legacy-$(date -u +%Y%m%d-%H%M%S)"
    as_user mv "$LIVE" "$LEG"
    as_user ln -s "$RELEASE" "$LIVE"
    OLD_TARGET="$LEG"
    echo "The previous in-place folder is kept as $LEG"
  fi
}
deactivate() {
  as_user ln -sfn "$OLD_TARGET" "$LIVE.flux-next" && as_user mv -T "$LIVE.flux-next" "$LIVE"
}
PREV_UP="$NGINX_DIR/.flux-upstream-$SITE_USER.prev"
restore_upstream() {
  if [ -f "$PREV_UP" ]; then
    $SUDO mv -f "$PREV_UP" "$UPSTREAM_FILE"
    $SUDO nginx -t >/dev/null 2>&1 && $SUDO systemctl reload nginx
  fi
}
check_nginx() {
  command -v curl >/dev/null 2>&1 || { echo "curl isn't installed, so the check through nginx is skipped."; return 0; }
  if grep -Eq 'listen[^;]*443' "$VHOST"; then SCHEME=https; PT=443; else SCHEME=http; PT=80; fi
  C="no answer"
  for i in 1 2 3 4 5 6 7 8 9 10; do
    C="$(curl -sk -o /dev/null -w '%{http_code}' --max-time 10 --resolve "$DOMAIN:$PT:127.0.0.1" "$SCHEME://$DOMAIN:$PT$CHECK_PATH" 2>/dev/null || true)"
    case "$C" in [234][0-9][0-9]) echo "Through nginx: GET $CHECK_PATH answered $C"; return 0 ;; esac
    sleep 1
  done
  echo "Through nginx, GET $CHECK_PATH answered $C after the switch." >&2
  return 1
}

activate
echo "$LIVE now points at release $RELEASE_ID"

if [ -n "$SLOT_PORT" ]; then
  if [ -f "$UPSTREAM_FILE" ]; then $SUDO cp -p "$UPSTREAM_FILE" "$PREV_UP"; fi
  write_upstream "$SLOT_PORT"
  if ! OUT="$($SUDO nginx -t 2>&1)"; then
    echo "$OUT" >&2
    restore_upstream; deactivate
    echo "nginx rejected the new upstream, so traffic stays on the previous version." >&2
    exit 1
  fi
  if ! $SUDO systemctl reload nginx; then
    restore_upstream; deactivate
    echo "nginx couldn't reload, so traffic stays on the previous version." >&2
    exit 1
  fi
  if ! check_nginx; then
    restore_upstream; deactivate
    echo "Switched back: the previous version is serving again." >&2
    exit 1
  fi
  $SUDO rm -f "$PREV_UP"
  echo "nginx now sends $DOMAIN to the new version (port $SLOT_PORT); requests already in progress finish on the previous one."
fi
echo "TYLIX_PREVIOUS_RELEASE $(basename "$OLD_TARGET")"
`;

/**
 * Keeps the live release and the previous one (rollback), deletes the rest.
 * A release an instance is still running from is never deleted.
 */
const CLEANUP = String.raw`
ACTIVE="$(readlink -f "$LIVE")"
INUSE=""
for SL in blue green; do
  if $SUDO systemctl is-active --quiet "app-$SITE_USER-$SL" 2>/dev/null && [ -f "$BASE/run-$SL.sh" ]; then
    INUSE="$INUSE $(sed -n "s/^cd '\(.*\)' || exit 1$/\1/p" "$BASE/run-$SL.sh")"
  fi
done
for d in "$RELEASES"/*; do
  [ -d "$d" ] || continue
  [ "$d" = "$ACTIVE" ] && continue
  [ "$d" = "$KEEP_PREVIOUS" ] && continue
  case "$INUSE" in *"$d"*) continue ;; esac
  $SUDO rm -rf --one-file-system "$d"
  $SUDO rm -f "$META/$(basename "$d")".*
  echo "Removed old release $(basename "$d")"
done
as_user git -C "$REPO" gc --auto --quiet >/dev/null 2>&1 || true
if [ "$LARAVEL" = "1" ] && [ -f "$LIVE/artisan" ]; then
  ( cd "$LIVE" && as_user "php$PHP_VERSION" artisan queue:restart ) || true
fi
echo "Kept $(ls -1 "$RELEASES" | wc -l) release(s)."
`;

/**
 * Lets the previous instance finish its requests, then stops it. DETACH=1 (the
 * deployer deploying itself, which runs inside that instance): the stop is
 * scheduled and this returns right away.
 */
const DRAIN = String.raw`
$SUDO systemctl enable "app-$SITE_USER-$SLOT" >/dev/null 2>&1 || true
[ -n "$OLD_UNIT" ] || exit 0
STOP="systemctl stop $OLD_UNIT; systemctl disable $OLD_UNIT >/dev/null 2>&1"
if [ "$OLD_UNIT" = "app-$SITE_USER" ]; then
  STOP="$STOP; rm -f /etc/systemd/system/$OLD_UNIT.service; systemctl daemon-reload"
fi
if [ "$DETACH" = "1" ]; then
  $SUDO systemd-run --quiet --collect --on-active="$DRAIN" /bin/sh -c "$STOP"
  echo "The previous version ($OLD_UNIT) stops in $DRAIN seconds, after finishing its requests."
  exit 0
fi
if [ "$DRAIN" -gt 0 ]; then
  echo "Letting $OLD_UNIT finish its requests for $DRAIN seconds"
  sleep "$DRAIN"
fi
$SUDO sh -c "$STOP"
echo "Stopped $OLD_UNIT"
`;

/** After a failure: removes the new instance and release, unless they turned out to be live. */
const FAILURE = String.raw`
if [ -n "$SLOT_PORT" ] && [ -f "$UPSTREAM_FILE" ] && grep -q "127.0.0.1:$SLOT_PORT;" "$UPSTREAM_FILE"; then
  echo "TYLIX_LIVE_KEPT 1"
  echo "The new version is already serving traffic, so it is left running."
  exit 0
fi
if [ -n "$SLOT" ]; then
  U="app-$SITE_USER-$SLOT"
  if [ -f "/etc/systemd/system/$U.service" ]; then
    $SUDO systemctl disable --now "$U" >/dev/null 2>&1 || true
    $SUDO rm -f "/etc/systemd/system/$U.service"
    $SUDO rm -rf "/etc/systemd/system/$U.service.d"
    $SUDO systemctl daemon-reload
    echo "Stopped and removed $U"
  fi
fi
if [ "$KEEP_RELEASE" != "1" ] && [ -n "$RELEASE" ] && [ -d "$RELEASE" ] && [ "$(readlink -f "$LIVE")" != "$RELEASE" ]; then
  $SUDO rm -rf --one-file-system "$RELEASE"
  $SUDO rm -f "$META/$RELEASE_ID".*
  echo "Removed the unfinished release $RELEASE_ID"
fi
echo "The previous version is still the one serving visitors."
`;

/** The script that turns zero-downtime deploys on for a site. */
export function enableScriptFor(site: ZdSite): string {
    return shellScript(
        { ...zdVars(site), SLOTS: usesSlots(site) ? "1" : "0", PHP: runtimeOf(site) === "php" ? "1" : "0" },
        UPSTREAM_FN + ENABLE,
    );
}

/** The script that turns them off again. */
export function disableScriptFor(site: ZdSite): string {
    return shellScript(
        {
            ...zdVars(site),
            SLOTS: usesSlots(site) ? "1" : "0",
            DRAIN: String(Math.max(1, drainSecondsOf(site))),
            START_COMMAND: s(site.start_command),
            PORT: String(Number(site.port) || 0),
        },
        disableScript(site),
    );
}

export const zdScripts = {
    prepare: (vars: Record<string, string>) => shellScript(vars, PREPARE),
    rollbackCheck: (vars: Record<string, string>) => shellScript(vars, ROLLBACK_CHECK),
    link: (vars: Record<string, string>) => shellScript(vars, ENV_WRITE_FN + "\n" + ERROR_PAGE_FN + "\n" + LINK + "\nflux_error_page\n"),
    memory: (vars: Record<string, string>) => shellScript(vars, MEMORY),
    start: (site: ZdSite, vars: Record<string, string>) => shellScript(vars, startScript(site)),
    switch: (vars: Record<string, string>) => shellScript(vars, SWITCH),
    cleanup: (vars: Record<string, string>) => shellScript(vars, CLEANUP),
    drain: (vars: Record<string, string>) => shellScript(vars, DRAIN),
    failure: (vars: Record<string, string>) => shellScript(vars, FAILURE),
};

// =====================================================================
// Ports (site_instances)
// =====================================================================

export interface InstanceRow {
    id: number;
    server_id: number;
    site_id: number;
    slot: string;
    port: number;
    release_id: string;
    deployment_id: number;
    status: string;
}

export async function instancesOf(siteId: number): Promise<InstanceRow[]> {
    return (await SiteInstance.where("site_id", siteId).get()) as unknown as InstanceRow[];
}

function isDuplicate(err: unknown): boolean {
    const e = err as { kind?: string; code?: string; message?: string } | null;
    return e?.kind === "duplicate_key" || e?.code === "ER_DUP_ENTRY" || /duplicate/i.test(String(e?.message ?? ""));
}

/**
 * Reserves a port for a site's slot. The candidate list leaves out every port
 * a Flux app on the server already has (instances and classic site ports) and
 * `avoid` (ports found busy on the server during this deploy). The unique
 * index settles races between two deploys picking the same port.
 */
export async function reservePort(
    site: { id: number; server_id: number },
    slot: Slot,
    deploymentId: number,
    releaseId: string,
    avoid: Set<number>,
): Promise<number> {
    const serverId = Number(site.server_id);

    // This slot's previous row belongs to an instance that is stopped or about to be replaced.
    for (const row of await instancesOf(site.id)) {
        if (row.slot === slot) await SiteInstance.delete(row.id);
    }

    const taken = new Set<number>(avoid);
    for (const row of (await SiteInstance.where("server_id", serverId).get()) as unknown as InstanceRow[]) {
        taken.add(Number(row.port));
    }
    for (const other of (await Site.where("server_id", serverId).get()) as unknown as { port: number }[]) {
        if (Number(other.port) > 0) taken.add(Number(other.port));
    }

    for (let port = PORT_MIN; port <= PORT_MAX; port++) {
        if (taken.has(port)) continue;
        try {
            await SiteInstance.create({
                server_id: serverId,
                site_id: site.id,
                slot,
                port,
                release_id: releaseId,
                deployment_id: deploymentId,
                status: "reserved",
            });
            return port;
        } catch (err) {
            if (isDuplicate(err)) continue;
            throw err;
        }
    }

    throw new Error(
        `No free app port is left between ${PORT_MIN} and ${PORT_MAX} on this server. The live version wasn't touched. Set TYLIX_APP_PORT_MIN / TYLIX_APP_PORT_MAX to widen the range.`,
    );
}

export async function setInstanceStatus(siteId: number, slot: string, status: string): Promise<void> {
    for (const row of await instancesOf(siteId)) {
        if (row.slot === slot) await SiteInstance.update(row.id, { status });
    }
}

export async function releaseInstance(siteId: number, slot: string): Promise<void> {
    for (const row of await instancesOf(siteId)) {
        if (row.slot === slot) await SiteInstance.delete(row.id);
    }
}

// =====================================================================
// Turning it on and off, settings, state
// =====================================================================

export class ZeroDowntimeError extends Error {
    constructor(
        message: string,
        public status = 422,
    ) {
        super(message);
    }
}

async function targetOf(site: ZdSite) {
    const server = (await Server.find(site.server_id)) as Record<string, unknown> | null;
    if (!server || (await teamIdOfRow(server as never)) !== (await teamIdOfRow(site as never))) {
        throw new ZeroDowntimeError("The server no longer exists.", 404);
    }
    return serverTarget(server as never);
}

function lastLine(stderr: string, stdout: string): string {
    const text = stderr.trim() || stdout.trim();
    const lines = text.split("\n").filter((l) => l.trim() !== "");
    return (lines[lines.length - 1] ?? "Command failed.").slice(0, 400);
}

async function busyDeploying(siteId: number): Promise<boolean> {
    const rows = (await Deployment.where("site_id", siteId).get()) as unknown as { status: string }[];
    return rows.some((d) => d.status === "queued" || d.status === "deploying");
}

export interface ZdState {
    supported: boolean;
    reason: string;
    enabled: boolean;
    mode: "blue-green" | "atomic";
    health_path: string;
    drain_seconds: number;
    shared_paths: string[];
    default_shared_paths: string[];
    keep_releases: number;
    active_slot: string | null;
    active_release: string | null;
    active_port: number | null;
    rollback: { release_id: string; commit: string; commit_message: string; deployed_at: string } | null;
    warnings: string[];
}

export const ZeroDowntime = {
    async state(site: ZdSite): Promise<ZdState> {
        const support = zdSupport(site);
        const enabled = isZeroDowntime(site);

        let activePort: number | null = null;
        if (enabled && site.zd_active_slot) {
            const live = (await instancesOf(site.id)).find((r) => r.slot === site.zd_active_slot);
            activePort = live ? Number(live.port) : null;
        } else if (enabled && usesSlots(site)) {
            activePort = Number(site.port) || null;
        }

        return {
            supported: support.ok,
            reason: support.reason,
            enabled,
            mode: usesSlots(site) ? "blue-green" : "atomic",
            health_path: healthPathOf(site),
            drain_seconds: drainSecondsOf(site),
            shared_paths: sharedPathsOf(site),
            default_shared_paths: defaultSharedPaths(site.type),
            keep_releases: ZD_KEEP_RELEASES,
            active_slot: enabled ? (s(site.zd_active_slot) || null) : null,
            active_release: enabled ? (s(site.zd_active_release) || null) : null,
            active_port: activePort,
            rollback: enabled ? await ZeroDowntime.rollbackTarget(site) : null,
            // Shown before turning it on too, so a custom script can be fixed first.
            warnings: support.ok ? scriptWarnings(site) : [],
        };
    },

    /**
     * The release to roll back to: the one that was live before the current
     * one (always kept on the server). The folder the site was converted from
     * ("legacy-...") isn't offered: it was built for the old path.
     */
    async rollbackTarget(site: ZdSite): Promise<ZdState["rollback"]> {
        const active = s(site.zd_active_release);
        if (!active) return null;

        const rows = (await Deployment.where("site_id", site.id).get()) as unknown as Record<string, unknown>[];
        const done = rows
            .filter((d) => d.status === "success" && s(d.strategy) === "zero_downtime" && s(d.release_id) !== "")
            .sort((a, b) => Number(b.id) - Number(a.id));

        const current = done.find((d) => s(d.release_id) === active);
        const previous = s(current?.previous_release_id);
        if (!previous || previous.startsWith("legacy-") || previous === active) return null;

        const built = done.find((d) => s(d.release_id) === previous);
        return {
            release_id: previous,
            commit: s(built?.commit_sha),
            commit_message: s(built?.commit_message),
            deployed_at: s(built?.finished_at),
        };
    },

    async enable(site: ZdSite): Promise<{ state: ZdState; log: string }> {
        const support = zdSupport(site);
        if (!support.ok) throw new ZeroDowntimeError(support.reason);
        if (isZeroDowntime(site)) return { state: await ZeroDowntime.state(site), log: "" };
        if (s(site.status) && s(site.status) !== "ready") throw new ZeroDowntimeError("Wait for the site to finish setting up first.", 409);
        if (await busyDeploying(site.id)) {
            throw new ZeroDowntimeError("A deployment is queued or running. Turn this on once it has finished.", 409);
        }

        const target = await targetOf(site);
        const result = await sshExec(target, enableScriptFor(site), 120_000);
        if (result.code !== 0) throw new ZeroDowntimeError(lastLine(result.stderr, result.stdout));

        await Site.update(site.id, {
            zero_downtime: 1,
            zd_active_slot: null,
            zd_active_release: null,
            ...(site.zd_shared_paths ? {} : { zd_shared_paths: JSON.stringify(defaultSharedPaths(site.type)) }),
        });

        const fresh = (await Site.find(site.id)) as ZdSite;
        return { state: await ZeroDowntime.state(fresh), log: String(result.stdout ?? "") };
    },

    async disable(site: ZdSite): Promise<{ state: ZdState; log: string }> {
        if (!isZeroDowntime(site)) return { state: await ZeroDowntime.state(site), log: "" };
        if (await busyDeploying(site.id)) {
            throw new ZeroDowntimeError("A deployment is queued or running. Turn this off once it has finished.", 409);
        }

        const target = await targetOf(site);
        const result = await sshExec(target, disableScriptFor(site), 240_000);
        if (result.code !== 0) throw new ZeroDowntimeError(lastLine(result.stderr, result.stdout));

        for (const row of await instancesOf(site.id)) await SiteInstance.delete(row.id);
        await Site.update(site.id, { zero_downtime: 0, zd_active_slot: null, zd_active_release: null });

        const fresh = (await Site.find(site.id)) as ZdSite;
        return { state: await ZeroDowntime.state(fresh), log: String(result.stdout ?? "") };
    },

    async saveSettings(site: ZdSite, body: Record<string, unknown>): Promise<ZdState> {
        const patch: Record<string, unknown> = {};

        if (body.health_path !== undefined) {
            const { path, error } = parseHealthPath(body.health_path);
            if (error) throw new ZeroDowntimeError(error);
            patch.zd_health_path = path;
        }
        if (body.drain_seconds !== undefined) {
            const n = Math.floor(Number(body.drain_seconds));
            if (!Number.isFinite(n) || n < 0 || n > ZD_MAX_DRAIN) {
                throw new ZeroDowntimeError(`The drain time must be between 0 and ${ZD_MAX_DRAIN} seconds.`);
            }
            patch.zd_drain_seconds = n;
        }
        if (body.shared_paths !== undefined) {
            const { paths, error } = parseSharedPaths(body.shared_paths);
            if (error) throw new ZeroDowntimeError(error);
            patch.zd_shared_paths = JSON.stringify(paths);
        }

        if (Object.keys(patch).length > 0) await Site.update(site.id, patch);
        const fresh = (await Site.find(site.id)) as ZdSite;
        return ZeroDowntime.state(fresh);
    },
};
