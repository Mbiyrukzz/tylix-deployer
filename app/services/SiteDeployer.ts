/**
 * Deploys a site that is already provisioned.
 *
 * HOW A DEPLOY RUNS NOW
 *
 *   1. The controller calls SiteDeployer.enqueue(): a Deployment row with
 *      status "queued" is created. Nothing runs yet.
 *   2. A runner loop (every 2s) claims queued rows and runs them. It runs in
 *      ONE process: every process that imports this file (unless
 *      TYLIX_DEPLOY_RUNNER=off) competes for the "deploy-runner" lease
 *      (Lease, renewed every 5s, lapses after 20s), and only the holder
 *      starts deployments and sweeps stale ones. If it stops, another
 *      process takes over within the lapse. Deployments a process already
 *      started finish there even if it loses the lease. The claim is still a
 *      conditional update, so two processes never run the same deployment.
 *   3. A running deployment heartbeats every 15s. If the process dies
 *      (restart, crash, deploying the deployer itself), the sweeper fails
 *      the row within ~2 minutes. A clean SIGTERM fails it immediately.
 *   4. Cancel: the controller sets cancel_requested. A queued row is simply
 *      closed. A running one is stopped: the runner kills the running
 *      commands on the server, and the deploy script's own rollback runs.
 *
 * Rules the runner follows when picking work:
 *   - at most TYLIX_DEPLOY_PER_SERVER (default 1) deployments per server at
 *     a time (builds are heavy), counting deploys running in any process
 *   - at most TYLIX_DEPLOY_CONCURRENCY (default 50) at once in total, a
 *     safety valve only: different servers never wait for each other
 *   - a deploy of the deployer itself (domain listed in TYLIX_SELF_DOMAIN)
 *     runs alone: it waits for everything else to finish, and nothing else
 *     starts while it runs. This is what used to kill other deploys.
 *
 * Phases, one SSH call each:
 *
 *   backup   only when the site has it on (DeployBackup.ts): databases and, if
 *            chosen, files. Nothing is deployed when it fails. Rollbacks skip it.
 *   pull     git pull --ff-only (token passed through git's env config),
 *            then prints the commit it landed on (saved on the history row)
 *   env      writes the saved env to the site's .env (mode 600)
 *   script   runs the deployment script as the isolated user
 *            (docker sites: as the ssh user through sudo, because Docker needs root)
 *   restart  restarts the app service (node, mern, python, java, go, ruby,
 *            dotnet, rust), or reloads php-fpm. Docker sites have no service:
 *            the deployment script itself swaps the container.
 *
 * Docker deploys:
 *   compose file  docker compose -p app-<user> up -d --build --remove-orphans
 *                 (your compose file must publish 127.0.0.1:${PORT}:<container port>)
 *   Dockerfile    build the image first, then replace the container; the old
 *                 container is only removed after the build succeeds, and the
 *                 previous image is restored if the new container doesn't stay up.
 *
 * Nothing here throws to the caller: failures are saved on the rows.
 */

import { randomBytes } from "node:crypto";
import { Site } from "../models/Site.js";
import { SiteCache } from "./SiteCache.js";
import { Server } from "../models/Server.js";
import { Deployment } from "../models/Deployment.js";
import { SitePlugin } from "../models/SitePlugin.js";
import { SourceProvider } from "../models/SourceProvider.js";
import { CryptoService } from "./CryptoService.js";
import { ENV_WRITE_FN, envVars, pinEnv } from "./EnvFile.js";
import { createMask, type Mask } from "./SecretMask.js";
import { ERROR_PAGE_FN } from "./ErrorPages.js";
import { sshExec, type SshResult } from "./Ssh.js";
import { getType, isAppRuntime, goBinaryOf, laravelRustBinaryOf, runsNpm } from "./SiteTypes.js";
import { appUnitScript } from "./SiteProvisioner.js";
import { getPlugin } from "./SitePlugins.js";
import { parseTime } from "./DeployState.js";
import { ChunkWriter, DeployLog, clipLog } from "./DeployLog.js";
import { Lease } from "./Lease.js";
import { mayRunBackgroundWork } from "./BackgroundWork.js";
import { shellScript, serverTarget, UNIT_PORTS_FN } from "./Shell.js";
import { teamIdOfRow } from "./TeamScope.js";
import { deployBackupOf, runBeforeDeploy } from "./DeployBackup.js";
import type { BackupServer } from "./BackupInstall.js";
import {
    CARRY_ASSETS,
    assetDirsOf,
    drainSecondsOf,
    healthPathOf,
    instancesOf,
    isZeroDowntime,
    readMarker,
    releaseIdFor,
    releaseInstance,
    reservePort,
    scriptWarnings,
    setInstanceStatus,
    sharedPathsOf,
    usesSlots,
    zdLayout,
    zdScripts,
    zdSupport,
    zdVars,
    type Slot,
    type ZdSite,
} from "./ZeroDowntime.js";

export interface DeployRow {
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
    app_directory: string;
    backend_directory: string;
    build_command: string;
    start_command: string;
    deploy_script: string;
    env_content: string;
    zero_downtime?: number;
    [key: string]: unknown;
}

export interface DeploymentRow {
    id: number;
    site_id: number;
    user_id: number;
    team_id: number | null;
    status: string;
    log: string;
    branch: string;
    commit_sha: string;
    commit_message: string;
    cancel_requested: number;
    runner: string;
    queued_at: string;
    started_at: string;
    finished_at: string;
    heartbeat_at: string;
    [key: string]: unknown;
}

interface Phase {
    title: string;
    /** One SSH call. A phase has a script or a run function. */
    script?: string;
    /** Phases that decide things between SSH calls (zero-downtime deploys). */
    run?: (api: PhaseApi) => Promise<void>;
    /** The pull phase prints the commit it landed on; execute() saves it. */
    capturesCommit?: boolean;
    /** This phase restarts services. For the deployer's own site it ends the process running the deploy. */
    restarts?: boolean;
    /** Saved on the deployment row while this phase runs (zero-downtime deploys). */
    stage?: string;
    /** Past the point of no return (traffic is switching): a cancel is ignored while it runs. */
    noCancel?: boolean;
}

interface PhaseApi {
    /** Runs a script on the server, streaming its output into the log. Returns whatever the exit code. */
    exec(script: string, what: string): Promise<SshResult>;
    /** Same, but a non-zero exit fails the deployment with the script's last line. */
    must(script: string, what: string): Promise<SshResult>;
    /** Fails the deployment with a script's result (as cancelled, if a cancel is under way). */
    fail(result: SshResult): never;
    /** Saves the commit marker lines a script printed on the history row. */
    saveCommit(stdout: string): Promise<void>;
    /** Adds a line to the log. */
    say(line: string): void;
}

interface Plan {
    phases: Phase[];
    /** Runs when the deployment fails or is cancelled, before it is recorded. */
    onFailure?: (api: PhaseApi) => Promise<void>;
}

// ---- tuning ----

const DEPLOY_TIMEOUT_MS = 20 * 60_000; // per SSH phase
const PHASE_GRACE_MS = 30_000; // extra wait before we stop waiting on sshExec itself
const HEARTBEAT_MS = 15_000; // a running deploy touches its rows this often
const STALE_MS = 2 * 60_000; // no heartbeat for this long = the process died
const SWEEP_MS = 30_000;
const POLL_MS = 2_000;
const CANCEL_POLL_MS = 2_000;
const STREAM_SAVE_MS = 1_000; // while a step prints output, store the new lines at most this often
const BEAT_STAMP_MS = 5_000; // a running deploy stamps heartbeat_at at most this often (the page warns after 45 s)
const OUTCOMES = new Set(["success", "failed", "cancelled"]);
const CANCEL_GRACE_MS = 45_000; // after a cancel, how long we wait for the phase to end before giving up on it
// A safety valve only. Waiting is per server (see tick), so different customers never queue behind each other.
const MAX_CONCURRENT = Math.max(1, Number(process.env.TYLIX_DEPLOY_CONCURRENCY) || 50);
// Deployments at once on one server (builds are heavy).
const PER_SERVER = Math.max(1, Math.trunc(Number(process.env.TYLIX_DEPLOY_PER_SERVER)) || 1);
// Only the process holding this lease starts deployments (see the top of the file).
const LEASE_TTL_MS = 20_000;
const LEASE_RENEW_MS = 5_000;
/**
 * Whether this process may run deployments. TYLIX_DEPLOY_RUNNER=on or off
 * decides. Unset: yes, except in a tylix CLI tool (mayRunBackgroundWork).
 */
function runnerEnabled(): boolean {
    const setting = String(process.env.TYLIX_DEPLOY_RUNNER ?? "").toLowerCase();
    if (setting === "off") return false;
    if (setting === "on") return true;
    return mayRunBackgroundWork();
}
const RUNNER_ENABLED = runnerEnabled();
const RUNNER_ID = `${process.pid}-${randomBytes(3).toString("hex")}`;
const lease = new Lease("deploy-runner", RUNNER_ID, LEASE_TTL_MS);

const COMMIT_MARK = "TYLIX_COMMIT ";
const COMMIT_MSG_MARK = "TYLIX_COMMIT_MSG ";

const s = (value: unknown) => String(value ?? "");
const nowIso = () => new Date().toISOString();

// Lives in DeployState (the channel process needs it without starting the runner).
export { parseTime };

/** True for the domain(s) of the deployer itself, set in TYLIX_SELF_DOMAIN (comma separated). */
export function isSelfDeploy(domain: string): boolean {
    const list = s(process.env.TYLIX_SELF_DOMAIN)
        .split(",")
        .map((d) => d.trim().toLowerCase())
        .filter(Boolean);
    return list.includes(s(domain).toLowerCase());
}

/** A deploy needs a repository the site was cloned from. */
export function canDeploy(site: DeployRow): boolean {
    return (
        getType(site.type)?.usesRepository !== false &&
        Number(site.source_control_id) !== 0 &&
        s(site.repository) !== ""
    );
}

/** Folder (relative to the site root) holding .env, or null if the type has no .env. */
function envDirFor(site: DeployRow): string | null {
    if (site.type === "wordpress") return null;
    const runtime = getType(site.type)?.runtime ?? "static";
    if (runtime === "php") return "";
    if (runtime === "node") return s(site.app_directory);
    if (runtime === "mern") return s(site.backend_directory);
    if (
        runtime === "python" ||
        runtime === "java" ||
        runtime === "go" ||
        runtime === "ruby" ||
        runtime === "dotnet" ||
        runtime === "rust" ||
        runtime === "docker"
    ) {
        return s(site.app_directory);
    }
    return null;
}

/** Absolute path of the .env file on the server, or "" when the type has none. */
export function envPathFor(site: DeployRow): string {
    const dir = envDirFor(site);
    if (dir === null) return "";
    const root = `/home/${site.isolated_user}/${site.domain}`;
    return dir ? `${root}/${dir}/.env` : `${root}/.env`;
}

/**
 * Wraps deploy steps so a failure rolls the code back to the previous commit
 * and re-runs the same steps there. (Node, static, python, java, go, ruby,
 * dotnet and rust deploys. Docker has its own rollback, see dockerDeployScript.)
 *
 * Cancelling kills the running command, which fires the ERR trap below, so a
 * cancelled deploy rolls back exactly like a failed one.
 */
function guardedSteps(steps: string[]): string {
    const body = steps.join("\n");
    return `cd "$SITE_ROOT"
SITE_USER="$(id -un)"
PREV="$(cat "/home/$SITE_USER/.prev-head-$SITE_USER" 2>/dev/null || true)"

redo() {
${body}
}

rollback() {
  set +e
  trap - ERR
  echo "Deployment failed, rolling back." >&2
  if [ -n "$PREV" ]; then
    git reset --keep "$PREV" >&2 && ( redo ) >&2
  fi
  echo "Command failed (exit $1): $2. Code rolled back to the previous version." >&2
  exit "$1"
}
trap 'rc=$?; cmd=$BASH_COMMAND; rollback "$rc" "$cmd"' ERR

redo`;
}

/**
 * The default script for a docker site. It runs as root (see the script phase),
 * with SITE_USER, SITE_ROOT, APP_DIR and PORT in the environment.
 *
 * A failed build never touches what is running. Only the Dockerfile path needs
 * an explicit rollback, because it replaces the container by hand.
 * Avoid "$" followed by "{" in this text: it sits inside a template literal.
 */
function dockerDeployScript(): string {
    return `cd "$SITE_ROOT"
WORK="$SITE_ROOT"
if [ -n "$APP_DIR" ]; then WORK="$SITE_ROOT/$APP_DIR"; fi
[ -d "$WORK" ] || { echo "Folder '$APP_DIR' was not found in the repository." >&2; exit 1; }
cd "$WORK"

command -v docker >/dev/null 2>&1 || { echo "Docker is not installed on this server. Install it from the server's Packages page, then deploy again." >&2; exit 1; }
docker info >/dev/null 2>&1 || { echo "The Docker daemon is not running. Start it with: systemctl enable --now docker" >&2; exit 1; }

NAME="app-$SITE_USER"
IMAGE="tylix-$SITE_USER"

COMPOSE=""
for f in compose.yaml compose.yml docker-compose.yml docker-compose.yaml; do
  if [ -f "$f" ]; then COMPOSE="$f"; break; fi
done

if [ -n "$COMPOSE" ]; then
  docker compose version >/dev/null 2>&1 || { echo "The Docker Compose plugin is not installed on this server. Install it from the server's Packages page, then deploy again." >&2; exit 1; }
  echo "Using $COMPOSE (project $NAME, app port $PORT)"
  PORT="$PORT" docker compose -p "$NAME" -f "$COMPOSE" up -d --build --remove-orphans
  sleep 5
  if [ -z "$(docker compose -p "$NAME" -f "$COMPOSE" ps -q)" ]; then
    docker compose -p "$NAME" -f "$COMPOSE" logs --tail 30 >&2 || true
    echo "No container is running after docker compose up. Check that your compose file publishes 127.0.0.1:$PORT." >&2
    exit 1
  fi
  echo "Compose project $NAME is up"
else
  [ -f Dockerfile ] || { echo "There is no Dockerfile or compose file in $WORK." >&2; exit 1; }

  echo "Building the image (the running container is untouched until this succeeds)"
  docker build -t "$IMAGE:new" .

  ENVARG=""
  if [ -f .env ]; then ENVARG="--env-file .env"; fi

  if docker image inspect "$IMAGE:latest" >/dev/null 2>&1; then
    docker tag "$IMAGE:latest" "$IMAGE:previous"
  fi
  docker tag "$IMAGE:new" "$IMAGE:latest"

  start_container() {
    docker run -d --name "$NAME" --restart unless-stopped $ENVARG -e PORT="$PORT" -p "127.0.0.1:$PORT:$PORT" "$1" >/dev/null
  }

  healthy() {
    sleep 5
    [ "$(docker inspect -f '{{.State.Running}} {{.RestartCount}}' "$NAME" 2>/dev/null)" = "true 0" ]
  }

  docker rm -f "$NAME" >/dev/null 2>&1 || true

  if start_container "$IMAGE:latest" && healthy; then
    echo "Container $NAME is running on 127.0.0.1:$PORT"
  else
    echo "The new container did not stay up. Last log lines:" >&2
    docker logs --tail 30 "$NAME" >&2 || true
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    if docker image inspect "$IMAGE:previous" >/dev/null 2>&1; then
      echo "Restoring the previous version." >&2
      docker tag "$IMAGE:previous" "$IMAGE:latest"
      start_container "$IMAGE:latest" || true
    fi
    echo "The new container did not stay up. Make sure the app listens on the PORT variable. The previous version was restored if there was one." >&2
    exit 1
  fi
fi

docker image prune -f >/dev/null 2>&1 || true
echo "Deployment completed."`;
}

/**
 * The default script for a zero-downtime Laravel release. It runs in the new
 * release folder while the previous release keeps serving, so there is no
 * maintenance mode and nothing to roll back: if it fails, the release is
 * simply thrown away.
 */
function laravelReleaseScript(): string {
    return `cd "$SITE_ROOT"
PHP="php$PHP_VERSION"
COMPOSER_BIN="$(command -v composer)" || { echo "Composer is not installed on this server. Install it from the Packages page, then deploy again." >&2; exit 1; }

$PHP -d error_reporting=22527 "$COMPOSER_BIN" install --no-dev --no-interaction --prefer-dist --optimize-autoloader
mkdir -p storage/framework/cache/data storage/framework/sessions storage/framework/views storage/logs bootstrap/cache

if [ -f package.json ]; then
  command -v npm >/dev/null || { echo "Node.js is not installed on this server. Install it from the Packages page, then deploy again." >&2; exit 1; }
  if [ -f package-lock.json ]; then npm ci; else npm install; fi
  npm run build
fi

# The previous release is still serving while this runs, so keep migrations
# backward compatible: add columns and tables now, drop or rename them in a
# later deploy once no release uses them.
$PHP artisan migrate --force
$PHP artisan storage:link 2>/dev/null || true
$PHP artisan optimize

echo "Release ready."`;
}

/**
 * Full-stack apps built by cargo or go (laravel-rust, Laravel-style Go apps)
 * also have a frontend built by vite or similar. The build tool is a
 * devDependency, so dev deps are installed. Empty when the build command runs
 * npm itself (so there is no second npm ci).
 */
function frontendStep(build: string): string {
    if (/\bnpm\s+(ci|install|i|run\s+build)\b/.test(build)) return "";
    return `if [ -f package.json ] && grep -Eq '"build"[[:space:]]*:' package.json; then
  command -v npm >/dev/null || { echo "This app has a package.json with a build script, but Node/npm is not installed on this server. Install it from the server's Packages page, then deploy again." >&2; exit 1; }
  if [ -f package-lock.json ]; then npm ci --include=dev --no-audit --no-fund; else npm install --include=dev --no-audit --no-fund; fi
  npm run build
fi`;
}

/**
 * Laravel-style Go apps ("Laravel for Go": ./app migrate, queue:work, serve)
 * get their migrations run after the build, like php artisan migrate --force
 * for Laravel. They are recognised without running anything: the binary
 * carries the help text of its migrate command, which these frameworks copy
 * from Laravel.
 *
 * In production these apps ask "The application is in production. Do you
 * really wish to run this command?", which nobody can answer during a deploy
 * (the answer defaults to no: "Command cancelled."). --force skips the
 * question. It is passed when the binary has that question or --force's help
 * text, or when `migrate --help` lists --force; otherwise plain migrate runs.
 * stdin is /dev/null so a question can never wait for an answer.
 */
function goMigrateStep(bin: string): string {
    return `FLUX_GO_BIN="./${bin}"
if [ -f "$FLUX_GO_BIN" ] && grep -aq 'Run the pending migrations' "$FLUX_GO_BIN"; then
  if grep -aqE 'Force the operation to run|The application is in production|Application In Production' "$FLUX_GO_BIN" \\
    || { "$FLUX_GO_BIN" migrate --help 2>&1 || true; } </dev/null | grep -q -- '--force'; then
    echo "Running the migrations ($FLUX_GO_BIN migrate --force)"
    "$FLUX_GO_BIN" migrate --force </dev/null
  else
    echo "Running the migrations ($FLUX_GO_BIN migrate)"
    "$FLUX_GO_BIN" migrate </dev/null
  fi
fi`;
}

/**
 * The build command, run as a function. A build command that chains steps
 * ("a && b") fails without stopping the script under set -e when "a" fails,
 * so a step written after it would run on the old build and hide the failure.
 * As the last command of a function, the chain's status becomes the
 * function's, and a failing function call does stop the script (and fires
 * the rollback). Only needed when steps follow the build.
 */
function buildFn(build: string): string {
    return `flux_build() {
${build}
}
flux_build`;
}

/**
 * Laravel for Rust, after cargo build --release (in the app folder):
 *
 * 1. target/release/app is linked to the package's binary (named after
 *    Cargo.toml's [package] name), so the default start command, the queue
 *    worker and the scheduler work whatever the app is called. A real file
 *    named app (a package called app) is left alone.
 * 2. The binary in the start command must exist, or the deploy stops here and
 *    says which binary the build did make.
 * 3. A missing APP_KEY is generated once (the app refuses to start without
 *    it) and added to .env, where it stays: lines added on the server are kept
 *    by later deploys (see EnvFile.ts).
 * 4. migrate --force, like php artisan migrate --force for Laravel. --force
 *    skips the "application is in production" question; stdin is /dev/null so
 *    nothing can wait for an answer.
 *
 * Failures end in a failing command, not exit, so a classic deploy still rolls
 * the code back. That command's text is the deploy's headline ("Command
 * failed (exit 1): test -x ./target/release/x. Code rolled back..."), so it
 * names the binary instead of saying "false".
 */
function laravelRustSteps(bin: string): string {
    return String.raw`FLUX_CRATE="$(sed -n '/^\[package\]/,/^\[/s/^name[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' Cargo.toml 2>/dev/null | head -n 1)"
if [ -n "$FLUX_CRATE" ] && [ "$FLUX_CRATE" != "app" ] && [ -f "target/release/$FLUX_CRATE" ] && { [ -L target/release/app ] || [ ! -e target/release/app ]; }; then
  ln -sfn "$FLUX_CRATE" target/release/app
  echo "target/release/app -> $FLUX_CRATE"
fi
FLUX_BIN="./${bin}"
if [ ! -x "$FLUX_BIN" ]; then
  echo "The start command runs $FLUX_BIN, but the build didn't make it.$([ -n "$FLUX_CRATE" ] && echo " Cargo.toml's package is $FLUX_CRATE, so its binary is ./target/release/$FLUX_CRATE (also reachable as ./target/release/app).") Fix the start command in the site's settings, then deploy again." >&2
  test -x "./${bin}"
fi
if [ -f .env ] && ! grep -Eq "^APP_KEY=[\"']?[^\"'[:space:]]" .env; then
  FLUX_KEY="$("$FLUX_BIN" key:generate --show </dev/null 2>/dev/null | grep -Eo 'base64:[A-Za-z0-9+/=]{40,}' | tail -n 1 || true)"
  if [ -z "$FLUX_KEY" ]; then FLUX_KEY="base64:$(head -c 32 /dev/urandom | base64 -w0)"; fi
  sed -i "/^APP_KEY=[\"']*[[:space:]]*[\"']*$/d" .env
  if [ -s .env ] && [ -n "$(tail -c1 .env)" ]; then printf '\n' >> .env; fi
  printf 'APP_KEY=%s\n' "$FLUX_KEY" >> .env
  echo "APP_KEY was missing, so a new one was added to .env"
fi
echo "Running the migrations ($FLUX_BIN migrate --force)"
"$FLUX_BIN" migrate --force </dev/null`;
}

export function defaultDeployScript(site: DeployRow): string {
    const runtime = getType(site.type)?.runtime ?? "static";
    const build = s(site.build_command).trim();
    const npmInstall = "if [ -f package-lock.json ]; then npm ci; else npm install; fi";
    const cd = (dir: string) => (dir ? `cd "$SITE_ROOT/${dir}"` : `cd "$SITE_ROOT"`);

    // Zero-downtime deploys build in a fresh release folder: a failure just
    // throws that folder away, so the git rollback wrapper isn't needed.
    const zdd = isZeroDowntime(site) && zdSupport(site as unknown as ZdSite).ok;
    const guarded = (steps: string[]) => (zdd ? steps.join("\n") : guardedSteps(steps));

    if (zdd && site.type === "laravel") return laravelReleaseScript();

    // Fails loudly if Composer is missing, so an empty path can never reach php.
    // error_reporting=22527 is E_ALL minus E_DEPRECATED and E_STRICT: Ubuntu's
    // packaged Composer is old and prints thousands of deprecation lines on PHP 8.4.
    const composer = `COMPOSER_BIN="$(command -v composer)" || { echo "Composer is not installed on this server. Install it from the server's Packages page, then deploy again." >&2; exit 1; }
php$PHP_VERSION -d error_reporting=22527 "$COMPOSER_BIN" install --no-dev --no-interaction --prefer-dist --optimize-autoloader`;

    if (site.type === "laravel") {
        return `cd "$SITE_ROOT"
SITE_USER="$(id -un)"
PREV="$(cat "/home/$SITE_USER/.prev-head-$SITE_USER" 2>/dev/null || true)"
PHP="php$PHP_VERSION"
COMPOSER_BIN="$(command -v composer)" || { echo "Composer is not installed on this server. Install it from the Packages page, then deploy again." >&2; exit 1; }
DOWN=0

install_deps() {
  $PHP -d error_reporting=22527 "$COMPOSER_BIN" install --no-dev --no-interaction --prefer-dist --optimize-autoloader
}

rollback() {
  set +e
  trap - ERR
  echo "Deployment failed, rolling back." >&2
  if [ -n "$PREV" ]; then
    git reset --keep "$PREV" >&2
    install_deps >&2
  fi
  if [ "$DOWN" = "1" ]; then $PHP artisan up >&2; fi
  echo "Command failed (exit $1): $2. Code rolled back; database migrations were NOT undone." >&2
  exit "$1"
}
trap 'rc=$?; cmd=$BASH_COMMAND; rollback "$rc" "$cmd"' ERR

install_deps

if [ -f package.json ]; then
  command -v npm >/dev/null || { echo "Node.js is not installed on this server. Install it from the Packages page, then deploy again." >&2; exit 1; }
  if [ -f package-lock.json ]; then npm ci; else npm install; fi
  npm run build
fi

$PHP artisan down --retry=60
DOWN=1
$PHP artisan migrate --force
$PHP artisan storage:link 2>/dev/null || true
$PHP artisan optimize:clear
$PHP artisan optimize
$PHP artisan up
DOWN=0

echo "Deployment completed."`;
    }

    if (site.type === "wordpress") {
        return `echo "Nothing to deploy for this site type."`;
    }

    if (runtime === "docker") {
        return dockerDeployScript();
    }

    if (runtime === "php") {
        return [`cd "$SITE_ROOT"`, `if [ -f composer.json ]; then`, composer, `fi`].join("\n");
    }

    if (runtime === "mern") {
        const lines = [cd(s(site.backend_directory)), npmInstall, "", cd(s(site.app_directory)), npmInstall];
        if (build) lines.push(build);
        return guarded(lines);
    }

    if (runtime === "python") {
        // gunicorn (django) or uvicorn + gunicorn (fastapi) are installed here as a safety net,
        // in case the project's requirements.txt doesn't list them.
        const server = site.type === "fastapi" ? "'uvicorn[standard]' gunicorn" : "gunicorn";
        const lines = [
            cd(s(site.app_directory)),
            `command -v python3 >/dev/null && python3 -c 'import venv, ensurepip' 2>/dev/null || { echo "Python 3 with venv is not installed on this server. Install it from the server's Packages page, then deploy again." >&2; exit 1; }`,
            `[ -d .venv ] || python3 -m venv .venv`,
            `.venv/bin/pip install --upgrade pip wheel`,
            `if [ -f requirements.txt ]; then .venv/bin/pip install -r requirements.txt; fi`,
            `.venv/bin/pip install ${server}`,
        ];
        if (build) lines.push(build);
        return guarded(lines);
    }

    if (runtime === "java") {
        // An empty build command auto-detects the wrapper or system Maven.
        const autodetect = `if [ -f mvnw ]; then sh mvnw -B -DskipTests package; elif [ -f gradlew ]; then sh gradlew build -x test; else mvn -B -DskipTests package; fi`;
        return guarded([
            cd(s(site.app_directory)),
            `command -v java >/dev/null && command -v javac >/dev/null || { echo "The JDK is not installed on this server. Install Java from the server's Packages page, then deploy again." >&2; exit 1; }`,
            build || autodetect,
        ]);
    }

    if (site.type === "tylix-go") {
        // A Tylix app with backend: "go". tylix build compiles the pages,
        // packs them into server/tylix.pack and runs go build, which embeds
        // the pack in server/bin/release/<name>, inside this release (so a
        // rollback runs the previous binary). Go's module and build caches
        // are in the site user's home, shared by the releases.
        // npm needs the dev dependencies (tsx, typescript) for the type check.
        return guarded([
            cd(s(site.app_directory)),
            `command -v npm >/dev/null || { echo "Node.js is not installed on this server. Install it from the server's Packages page, then deploy again." >&2; exit 1; }`,
            `command -v go >/dev/null || { echo "Go is not installed on this server. Install it from the server's Packages page, then deploy again." >&2; exit 1; }`,
            `[ -f server/go.mod ] || { echo "server/go.mod was not found, so this isn't a Tylix app with backend: \\"go\\". Use the Tylix site type for a Node backend." >&2; exit 1; }`,
            // tylix build starts go itself (not through the go function above),
            // so pick the toolchain server/go.mod asks for here.
            `if [ -z "\${GOTOOLCHAIN:-}" ]; then FLUX_GO_TC="$(cd server && flux_go_toolchain)" || exit 1; if [ -n "$FLUX_GO_TC" ]; then export GOTOOLCHAIN="$FLUX_GO_TC"; fi; fi`,
            `if [ -f package-lock.json ]; then npm ci --include=dev --no-audit --no-fund; else npm install --include=dev --no-audit --no-fund; fi`,
            build || "npm run build",
        ]);
    }

    if (runtime === "go") {
        // Frontend first (it may write files the binary embeds), then the
        // binary, then the migrations of Laravel-style apps. The app is
        // restarted after the script (and queue workers by their plugin).
        const steps = [
            cd(s(site.app_directory)),
            `command -v go >/dev/null || { echo "Go is not installed on this server. Install it from the server's Packages page, then deploy again." >&2; exit 1; }`,
        ];
        const frontend = frontendStep(build);
        if (frontend) steps.push(frontend);
        steps.push(build || "go build -o app .");
        steps.push(goMigrateStep(goBinaryOf(site.start_command)));
        return guarded(steps);
    }

    if (runtime === "ruby") {
        // Gems go in vendor/bundle inside the site, so nothing is installed system-wide.
        // A build command (assets, migrations) is optional and left empty by default.
        const lines = [
            cd(s(site.app_directory)),
            `command -v ruby >/dev/null && command -v bundle >/dev/null || { echo "Ruby is not installed on this server. Install it from the server's Packages page, then deploy again." >&2; exit 1; }`,
            // Zero-downtime: gems live in a cache shared by the releases, so each
            // release only installs what changed (installing never touches the gems
            // the live release uses).
            zdd ? `bundle config set --local path "$FLUX_CACHE_DIR/bundle"` : `bundle config set --local path vendor/bundle`,
            `bundle config set --local without 'development test'`,
            `bundle install`,
        ];
        if (build) lines.push(build);
        return guarded(lines);
    }

    if (runtime === "dotnet") {
        return guarded([
            cd(s(site.app_directory)),
            `command -v dotnet >/dev/null || { echo "The .NET SDK is not installed on this server. Install it from the server's Packages page, then deploy again." >&2; exit 1; }`,
            `export DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1`,
            build || "dotnet publish -c Release -o publish",
        ]);
    }

    if (site.type === "tylix-rust") {
        // A Tylix app with backend: "rust". tylix build compiles the pages,
        // then runs cargo build --release, which embeds them in the binary.
        // npm needs the dev dependencies (tsx, typescript) for the type check.
        const steps = [
            cd(s(site.app_directory)),
            `command -v npm >/dev/null || { echo "Node.js is not installed on this server. Install it from the server's Packages page, then deploy again." >&2; exit 1; }`,
            `command -v cargo >/dev/null || { echo "Rust is not installed on this server. Install it from the server's Packages page, then deploy again." >&2; exit 1; }`,
            // The crate is in server/ (backend/ in apps made by create-tylix 2.2.0).
            `if [ -f server/Cargo.toml ]; then FLUX_RUST_DIR=server; elif [ -f backend/Cargo.toml ]; then FLUX_RUST_DIR=backend; else echo "Neither server/Cargo.toml nor backend/Cargo.toml was found, so this isn't a Tylix app with backend: \\"rust\\". Use the Tylix site type for a Node backend." >&2; exit 1; fi`,
            `if [ -f package-lock.json ]; then npm ci --include=dev --no-audit --no-fund; else npm install --include=dev --no-audit --no-fund; fi`,
            // The app template turns on thin LTO, which re-optimises every crate
            // at link time: about 3 minutes per deploy even for a one-line change,
            // against seconds without it (measured on 4 cores; slower on a small
            // server). Off unless set already: a custom deployment script can
            // export CARGO_PROFILE_RELEASE_LTO=thin to have it back.
            `export CARGO_PROFILE_RELEASE_LTO="\${CARGO_PROFILE_RELEASE_LTO:-false}" CARGO_PROFILE_RELEASE_INCREMENTAL="\${CARGO_PROFILE_RELEASE_INCREMENTAL:-true}"`,
        ];
        if (zdd) {
            // A fresh release has no backend/target, so cargo would compile every
            // dependency again. cargo writes to a cache kept across releases
            // instead (tylix build and tylix start follow CARGO_TARGET_DIR), and
            // the binary is copied into this release (<crate dir>/target/release),
            // where tylix start looks
            // when the service runs: each release keeps its own binary, so a
            // rollback runs the previous one.
            // The build command must stay the script's last command (see the rust
            // branch below), so the copy runs on exit, only after a success.
            steps.push(
                `export CARGO_TARGET_DIR="$FLUX_CACHE_DIR/cargo-target" FLUX_APP_ROOT="$PWD"
FLUX_CRATE="$(sed -n 's/^name[[:space:]]*=[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$FLUX_RUST_DIR/Cargo.toml" | head -n 1)"
flux_copy_binary() {
  if [ ! -x "$CARGO_TARGET_DIR/release/$FLUX_CRATE" ]; then
    echo "The release binary $FLUX_CRATE wasn't built. The build command must run tylix build (npm run build), with backend: \\"rust\\" in tylix.config." >&2
    return 1
  fi
  mkdir -p "$FLUX_APP_ROOT/$FLUX_RUST_DIR/target/release"
  cp -p "$CARGO_TARGET_DIR/release/$FLUX_CRATE" "$FLUX_APP_ROOT/$FLUX_RUST_DIR/target/release/$FLUX_CRATE"
  echo "Release binary: $FLUX_RUST_DIR/target/release/$FLUX_CRATE ($(du -h "$FLUX_APP_ROOT/$FLUX_RUST_DIR/target/release/$FLUX_CRATE" | cut -f1))"
}
trap 'rc=$?; if [ "$rc" = 0 ]; then flux_copy_binary || exit 1; fi' EXIT`,
                build || "npm run build",
            );
            return guarded(steps);
        }
        steps.push(build || "npm run build");
        return guarded(steps);
    }

    if (runtime === "rust") {
        const steps = [
            cd(s(site.app_directory)),
            `command -v cargo >/dev/null || { echo "Rust is not installed on this server. Install it from the server's Packages page, then deploy again." >&2; exit 1; }`,
        ];
        // Full-stack frameworks (laravel-rust and friends) build their frontend with vite.
        const frontend = frontendStep(build);
        if (frontend) steps.push(frontend);
        if (zdd) {
            // A fresh release has no target/ folder, so cargo would rebuild everything.
            // Build in a cache kept across releases (incremental), and copy the
            // binaries into this release, where the start command expects them.
            // The copy runs right after every cargo call (the function below), so a
            // build command can use the binary straight away, like laravel-rust's
            // "cargo build --release && ./target/release/app migrate --force".
            steps.push(
                `export CARGO_TARGET_DIR="$FLUX_CACHE_DIR/cargo-target" FLUX_APP_ROOT="$PWD"
flux_sync_bins() {
  for p in release debug; do
    [ -d "$CARGO_TARGET_DIR/$p" ] || continue
    mkdir -p "$FLUX_APP_ROOT/target/$p"
    find "$CARGO_TARGET_DIR/$p" -maxdepth 1 -type f -perm -u+x -exec cp -p {} "$FLUX_APP_ROOT/target/$p/" \\;
  done
}
cargo() { command cargo "$@" && flux_sync_bins; }
export -f cargo flux_sync_bins
# The build command must stay the script's last command: set -e ignores a failure
# in the middle of "a && b && c", so anything after it would hide that failure.
# The final copy (for cargo started by make or sh, without the function) runs on exit.
trap 'rc=$?; if [ "$rc" = 0 ]; then flux_sync_bins || exit 1; fi' EXIT`,
            );
        }
        const cargoBuild = build || "cargo build --release";
        // Laravel (Rust) runs steps after the build, so its build runs as a
        // function (buildFn) to keep a failing "a && b" build from being hidden.
        if (site.type === "laravel-rust") {
            // Laravel for Rust: the binary's own steps follow the build. With
            // releases, the cargo function above has already copied the
            // binary into this release by then.
            steps.push(buildFn(cargoBuild), laravelRustSteps(laravelRustBinaryOf(site.start_command)));
            return guarded(steps);
        }
        steps.push(cargoBuild);
        return guarded(steps);
    }

    // node and static. A Static site without a build command serves the
    // repository as it is: nothing to install.
    if (!runsNpm(site)) return guarded([cd(s(site.app_directory)), `echo "Static files, nothing to build."`]);
    const lines = [cd(s(site.app_directory)), npmInstall];
    if (build) lines.push(build);
    return guarded(lines);
}

// The deploy_log column is MEDIUMTEXT (16 MB). Keep the tail, because that is
// where the error is (DeployLog.clipLog, shared with the readers).
const clip = clipLog;

function lastLine(stderr: string, stdout: string): string {
    const text = stderr.trim() || stdout.trim();
    const lines = text.split("\n").filter((l) => l.trim() !== "");
    return (lines[lines.length - 1] ?? "Command failed.").slice(0, 300);
}

/**
 * One sentence explaining a failure that the last line alone doesn't, or "".
 * The common one: a deployment script (often copied from another host) that
 * restarts its own services. It runs as the site's isolated user, which has no
 * systemd user session ("Failed to connect to bus") and no password-less sudo.
 */
export function failureHint(stderr: string, stdout: string): string {
    const text = `${stderr}\n${stdout}`;
    if (/Failed to connect to (the )?bus|sudo: (a password is required|a terminal is required)/.test(text)) {
        return (
            " The deployment script runs as the site's own user, which can't start or restart system services " +
            "(systemctl --user has no session to talk to, and sudo asks for a password). It doesn't need to: after the script, " +
            "Flux restarts the app's service (app-<site user>) with the start command from the site's settings. " +
            "Remove the systemctl and sudo lines from the deployment script."
        );
    }
    if (/application is in production/i.test(text) && /Command cancelled/i.test(text)) {
        return (
            " The command asked to confirm running in production. Nobody can answer during a deploy, so it was cancelled. " +
            "Add --force to it in the deployment script (for example ./app migrate --force)."
        );
    }
    // A build command that copies over the binary while the app (or its Reverb,
    // or its queue worker) runs it. go build itself is fine: it replaces the file.
    if (/Text file busy/i.test(text)) {
        return (
            " A running program was being overwritten in place (cp, scp or install onto the binary the app runs). " +
            "Write the new binary under another name and rename it over the old one, which is safe while it runs: " +
            "for example go build -o app.new . && mv app.new app. Flux restarts the app and the services running from the site folder afterwards."
        );
    }
    // Laravel (Rust): the start command names a binary the build didn't make (see laravelRustSteps).
    const missing = /^The start command runs \S+, but the build didn't make it\..*$/m.exec(text);
    if (missing) return " " + missing[0].slice(0, 400);
    return "";
}

/**
 * Cleans one line of live output: strips colour codes, keeps only the final state of
 * progress lines that overwrite themselves with \r (npm, composer, git), and drops the
 * commit marker lines (those are read from the full output instead).
 * Returns null for a line that should not be shown.
 */
function tidyLine(raw: string): string | null {
    let line = raw.replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, "");
    if (line.includes("\r")) line = line.split("\r").filter((part) => part.length > 0).pop() ?? "";
    line = line.replace(/\s+$/, "");

    // Marker lines (TYLIX_COMMIT, TYLIX_PREVIOUS, ...) are read from the full output instead.
    const trimmed = line.trim();
    if (/^TYLIX_[A-Z_]+ /.test(trimmed)) return null;

    return line;
}

/** Pulls the commit marker lines out of a phase's output. Returns what was found and the cleaned text. */
function extractCommit(text: string): { sha: string; message: string; clean: string } {
    let sha = "";
    let message = "";
    const kept: string[] = [];

    for (const line of text.split("\n")) {
        const t = line.trim();

        if (t.startsWith(COMMIT_MSG_MARK)) {
            try {
                message = Buffer.from(t.slice(COMMIT_MSG_MARK.length).trim(), "base64").toString("utf8").trim();
            } catch {
                message = "";
            }
            continue;
        }

        if (t.startsWith(COMMIT_MARK)) {
            const value = t.slice(COMMIT_MARK.length).trim();
            if (/^[0-9a-f]{7,64}$/i.test(value)) sha = value;
            continue;
        }

        kept.push(line);
    }

    return { sha, message: message.slice(0, 500), clean: kept.join("\n").trim() };
}

/** Same pool file the site-creation job writes (socket name matches the nginx vhost). */
export function fpmPool(site: Pick<DeployRow, "isolated_user" | "php_version">): string {
    return `[${site.isolated_user}]
user = ${site.isolated_user}
group = ${site.isolated_user}
listen = /run/php/php${s(site.php_version)}-fpm-${site.isolated_user}.sock
listen.owner = www-data
listen.group = www-data
pm = ondemand
pm.max_children = 10
pm.process_idle_timeout = 10s
`;
}

/** A plugin installed on the site being deployed, with the port its service holds. */
interface PluginUse {
    plugin: string;
    port: number;
}

/** The port in a site_plugins row's config (0 when none). */
function pluginPort(config: unknown): number {
    try {
        return Number(JSON.parse(String(config || "{}")).port) || 0;
    } catch {
        return 0;
    }
}

/**
 * The saved environment a deploy writes: decrypted, with the keys the
 * installed plugins own (their ports) pinned. See pinEnv.
 */
function deployEnv(site: DeployRow, plugins: PluginUse[]) {
    const text = s(site.env_content) ? CryptoService.decrypt(s(site.env_content)) : "";
    const pins: Record<string, string> = {};
    for (const p of plugins) {
        const def = getPlugin(p.plugin);
        if (def?.envPins && p.port > 0) Object.assign(pins, def.envPins(p.port));
    }
    return pinEnv(text, pins);
}

/**
 * After a deploy: restarts the services of this site's plugins, then every
 * other running service that runs from the site's folder as its user (a
 * Reverb, a worker or a scheduler daemon set up by hand). Those run the
 * binary or code the deploy just replaced: a Go or Rust binary is a new file
 * after the build, and a process keeps running the old one until it restarts.
 *
 * A plugin service that doesn't come back fails the step. One set up by hand
 * only gets a warning: Flux didn't make it, and the site itself is live.
 */
function pluginRestartScript(plugins: string[], releases = false): string {
    const units = plugins.map((p) => getPlugin(p)?.service).filter((u): u is { unit: string; reload?: boolean } => !!u);

    // With releases, a reload would keep the old release's folder (the process
    // resolved the site link when it started): restart so it follows the link.
    const calls = units
        .map((u) => `bounce "${u.unit}" ${u.reload && !releases ? "reload" : "restart"}`)
        .join("\n");

    return `
bounce() {
  U="$1"
  if [ ! -f "/etc/systemd/system/$U.service" ]; then
    echo "No service $U, skipping."
    return 0
  fi
  if [ "$2" = "reload" ]; then
    $SUDO systemctl reload "$U" || $SUDO systemctl restart "$U"
  else
    $SUDO systemctl restart "$U"
  fi
  sleep 3
  if $SUDO systemctl is-active --quiet "$U"; then
    echo "$U is running"
  else
    $SUDO journalctl -u "$U" -n 15 --no-pager || true
    echo "The service $U did not stay up after the deploy." >&2
    return 1
  fi
}
${calls}
${COMPANIONS_SCRIPT(units.map((u) => u.unit))}
${units.length === 0 ? `[ "$FLUX_FOUND" = "1" ] || echo "No other services run from this site's folder."` : ""}`;
}

/**
 * Bash: restarts the running services, other than the app's and the ones
 * given, whose WorkingDirectory or ExecStart is in the site folder and that
 * run as the site's user. Uses $LIVE (releases) or $SITE_ROOT.
 */
const COMPANIONS_SCRIPT = (skip: string[]) => `
FLUX_ROOT="\${LIVE:-\${SITE_ROOT:-}}"
FLUX_FOUND=0
FLUX_SKIP=" ${skip.join(" ")} app-$SITE_USER app-$SITE_USER-blue app-$SITE_USER-green "
in_site() {
  case "$1" in "$FLUX_ROOT"|"$FLUX_ROOT"/*|"$FLUX_ROOT "*) return 0 ;; esac
  return 1
}
if [ -n "$FLUX_ROOT" ]; then
  for F in /etc/systemd/system/*.service; do
    [ -f "$F" ] || continue
    U="$(basename "$F" .service)"
    case "$FLUX_SKIP" in *" $U "*) continue ;; esac
    grep -qx "User=$SITE_USER" "$F" || continue
    HIT=0
    while IFS= read -r V; do
      if in_site "$V"; then HIT=1; break; fi
    done <<FLUX_PATHS
$(sed -n 's/^\\(WorkingDirectory\\|ExecStart\\)=[-@!+:]*//p' "$F")
FLUX_PATHS
    [ "$HIT" = "1" ] || continue
    $SUDO systemctl is-active --quiet "$U" || continue
    FLUX_FOUND=1
    echo "Restarting $U too: it runs from this site's folder, so it was still running the previous build."
    bounce "$U" restart || echo "WARNING: $U (not made by Flux) didn't stay up after the deploy. The site itself is live." >&2
  done
fi`;

/**
 * Stops whatever the deployment script is running on the server.
 *
 * It finds the runner script's bash process and kills the whole process tree
 * UNDER it (never the runner itself). The runner then sees a failing command,
 * its ERR trap fires, and the script rolls back on its own, exactly as for any
 * other failure (for Laravel that includes "artisan up").
 *
 * The pull phase has no runner script, so a running `git pull` is stopped too.
 */
function cancelScript(site: DeployRow): string {
    const docker = (getType(site.type)?.runtime ?? "static") === "docker";
    const pattern = docker
        ? `^bash /run/tylix-deploy-$SITE_USER\\.sh$`
        : `^bash /home/$SITE_USER/\\.deploy-$SITE_USER\\.sh$`;

    return shellScript(
        { SITE_USER: site.isolated_user, SITE_ROOT: `/home/${site.isolated_user}/${site.domain}` },
        `
kill_tree() {
  for c in $(pgrep -P "$1" || true); do kill_tree "$c"; done
  $SUDO kill -TERM "$1" 2>/dev/null || true
}
RUNNER_RE="${pattern}"
STOPPED=0
for i in 1 2 3 4 5 6 7 8 9 10 11 12; do
  for P in $(pgrep -f "$RUNNER_RE" || true); do
    for c in $(pgrep -P "$P" || true); do
      kill_tree "$c"
      STOPPED=1
    done
  done
  if [ "$STOPPED" = "1" ]; then break; fi
  sleep 1
done
if $SUDO pkill -TERM -u "$SITE_USER" -f "^git (pull|fetch|clone)" 2>/dev/null; then STOPPED=1; fi
if [ "$STOPPED" = "1" ]; then echo "Stopped the running commands on the server."; else echo "Nothing was running on the server to stop."; fi`,
    );
}

/**
 * Restarts the app and only reports success once its port is served by the
 * process that was just started, so a deploy never ends "successful" while
 * nginx answers 502.
 *
 * - The service app-$SITE_USER exists: restart it (the usual case).
 * - It doesn't (provisioning skipped it, the server was rebuilt, or the app was
 *   started by hand): create it, so the app starts on boot and comes back after
 *   a crash. A copy of the app already holding the port is handed over:
 *     - run by Supervisor: that program is restarted instead, nothing is created;
 *     - run by hand as the site's user: the service is started and the old
 *       process stopped, from a detached systemd job (when the app is the
 *       deployer itself, stopping it ends this SSH session);
 *     - run by anyone else: the deploy fails and says which process it is.
 */
function appRestartScript(site: DeployRow): string {
    return `
${UNIT_PORTS_FN}
UNIT="app-$SITE_USER"
WAIT_SECS=45
HOW="systemd"
OLD_PID=""

listener() {
  $SUDO ss -ltnpH "sport = :$PORT" 2>/dev/null | grep -o 'pid=[0-9]*' | head -n 1 | cut -d= -f2 || true
}
describe() {
  echo "process $1 ($(ps -o args= -p "$1" 2>/dev/null | cut -c1-120 || true)), user $(stat -c %U "/proc/$1" 2>/dev/null || echo unknown)"
}
supervised_by() {
  command -v supervisorctl >/dev/null 2>&1 || return 0
  ST="$($SUDO supervisorctl status 2>/dev/null || true)"
  P="$1"
  while [ -n "$P" ] && [ "$P" -gt 1 ]; do
    NAME="$(echo "$ST" | awk -v p="pid $P," 'index($0, p) { print $1; exit }')"
    if [ -n "$NAME" ]; then echo "$NAME"; return 0; fi
    P="$(ps -o ppid= -p "$P" 2>/dev/null | tr -d ' ' || true)"
  done
}
serving() {
  L="$(listener)"
  [ -n "$L" ] || return 1
  if [ "$HOW" = "systemd" ]; then
    grep -q "/$UNIT.service" "/proc/$L/cgroup" 2>/dev/null
  else
    [ "$L" != "$OLD_PID" ]
  fi
}

if [ "$PORT" = "0" ]; then
  if [ ! -f "/etc/systemd/system/$UNIT.service" ]; then
    echo "No service $UNIT yet. Creating it so the app starts on boot and restarts after a crash."
${appUnitScript(site)}
  fi
  $SUDO systemctl restart "$UNIT"
  sleep 3
  if $SUDO systemctl is-active --quiet "$UNIT"; then
    echo "App restarted and running"
    exit 0
  fi
  $SUDO journalctl -u "$UNIT" -n 25 --no-pager || true
  echo "The app did not stay up after the restart." >&2
  exit 1
fi

if [ -f "/etc/systemd/system/$UNIT.service" ]; then
  $SUDO systemctl restart "$UNIT" || true
else
  OLD_PID="$(listener)"
  PROG=""
  if [ -n "$OLD_PID" ]; then PROG="$(supervised_by "$OLD_PID")"; fi

  if [ -n "$PROG" ]; then
    HOW="supervisor"
    echo "Port $PORT is served by the Supervisor program $PROG. Restarting it."
    $SUDO systemd-run --quiet --collect supervisorctl restart "$PROG" || $SUDO supervisorctl restart "$PROG"
  else
    if [ -n "$OLD_PID" ] && [ "$(stat -c %U "/proc/$OLD_PID" 2>/dev/null || true)" != "$SITE_USER" ]; then
      echo "Port $PORT is already taken by $(describe "$OLD_PID"), not by $SITE_USER, so the app can't start on it. Stop that process or give the site another port, then deploy again." >&2
      exit 1
    fi
    if [ -n "$OLD_PID" ]; then
      echo "The app was started by hand ($(describe "$OLD_PID")) and nothing would restart it after a crash or reboot."
      echo "Replacing it with the service $UNIT."
    else
      echo "No service $UNIT yet, so nothing was running the app. Creating it so the app starts on boot and restarts after a crash."
    fi
${appUnitScript(site)}
    if [ -n "$OLD_PID" ]; then
      $SUDO systemd-run --quiet --collect /bin/sh -c "kill -TERM $OLD_PID 2>/dev/null; for i in 1 2 3 4 5 6 7 8 9 10; do ss -ltnH 'sport = :$PORT' | grep -q . || break; sleep 1; done; kill -KILL $OLD_PID 2>/dev/null; systemctl restart $UNIT"
    else
      $SUDO systemctl restart "$UNIT" || true
    fi
  fi
fi

for i in $(seq 1 $WAIT_SECS); do
  if serving; then
    echo "App is running and answering on port $PORT"
    exit 0
  fi
  sleep 1
done

echo "The app isn't answering on port $PORT after $WAIT_SECS seconds, so the site would show 502."
if [ "$HOW" = "systemd" ]; then
  $SUDO systemctl status "$UNIT" --no-pager -n 0 2>/dev/null | head -n 5 || true
  $SUDO journalctl -u "$UNIT" -n 25 --no-pager || true
  ELSEWHERE="$(unit_ports "$UNIT")"
  if [ -n "$ELSEWHERE" ]; then
    echo "The app is running, but it listens on $ELSEWHERE instead of port $PORT, where nginx sends the site's traffic." >&2
    echo "Make it listen on the PORT environment variable ($PORT): read PORT in the app, or pass it in the start command (for example: your-app serve --port \\$PORT). Don't put a fixed port in .env: zero-downtime deploys give each version its own port." >&2
    exit 1
  fi
else
  $SUDO supervisorctl tail "$PROG" 2>/dev/null | tail -n 25 || true
fi
L="$(listener)"
if [ -n "$L" ]; then echo "Port $PORT is held by $(describe "$L")."; fi
echo "Check the start command, and that the app listens on the PORT environment variable ($PORT)." >&2
exit 1`;
}

function buildPhases(site: DeployRow, source: { kind: string; token: string } | null, plugins: PluginUse[]): Phase[] {
    const runtime = getType(site.type)?.runtime ?? "static";
    const root = `/home/${site.isolated_user}/${site.domain}`;

    const base: Record<string, string> = {
        SITE_USER: site.isolated_user,
        SITE_ROOT: root,
        DOMAIN: site.domain,
        PHP_VERSION: s(site.php_version),
        BRANCH: s(site.branch),
        APP_DIR: s(site.app_directory),
        BACKEND_DIR: s(site.backend_directory),
        PORT: String(Number(site.port) || 0),
    };

    const phases: Phase[] = [];

    // ---- pull ----
    if (source) {
        const gitUser = source.kind === "gitlab" ? "oauth2" : "x-access-token";
        phases.push({
            title: "Pulling the latest code",
            capturesCommit: true,
            script: shellScript(
                { ...base, GIT_USER: gitUser, GIT_TOKEN: source.token },
                `
cd "$SITE_ROOT"
[ -d .git ] || { echo "There is no git repository in $SITE_ROOT." >&2; exit 1; }
as_user git rev-parse HEAD | $SUDO tee "/home/$SITE_USER/.prev-head-$SITE_USER" >/dev/null
AUTH="$(printf '%s:%s' "$GIT_USER" "$GIT_TOKEN" | base64 -w0)"
as_user env GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraHeader "GIT_CONFIG_VALUE_0=Authorization: Basic $AUTH" git pull --ff-only origin "$BRANCH"
echo "${COMMIT_MARK}$(as_user git rev-parse HEAD)"
echo "${COMMIT_MSG_MARK}$(as_user git log -1 --format=%s | base64 -w0)"`,
            ),
        });
    }

    // ---- env ----
    // The saved env wins, lines added on the server are kept, and the defaults
    // are added once (see EnvFile.ts). Runs with no saved env too, for those.
    const envPath = envPathFor(site);
    const envText = deployEnv(site, plugins).text;
    if (envPath) {
        phases.push({
            title: "Writing .env",
            script: shellScript(
                { ...base, ...envVars(site, envText), ENV_PATH: envPath },
                `${ENV_WRITE_FN}
flux_write_env "$ENV_PATH" "$ENV_PATH"`,
            ),
        });
    }

    // ---- php-fpm pool ----
    // Self-healing, and deliberately BEFORE the build: nginx sends PHP to this
    // site's own FPM socket, so a missing pool means a 502 no matter what the
    // app does. Doing this first means a failing build can't leave it broken.
    if (runtime === "php") phases.push(fpmCheckPhase(site, base));

    // ---- script ----
    const runner = runnerFor(site);
    const phpCheck = phpCheckFor(site);

    if (runtime === "docker") {
        // Docker needs root, so this script runs as the ssh user through sudo, not as
        // the isolated user. It is written to a root-owned file in /run (writable by
        // root only, so the site user can never edit what root is about to run).
        // The path is fixed per site so a cancel can find the process.
        phases.push({
            title: "Building and starting the container",
            script: shellScript(
                { ...base, SCRIPT_B64: Buffer.from(runner, "utf8").toString("base64") },
                `
RUNNER="/run/tylix-deploy-$SITE_USER.sh"
printf %s "$SCRIPT_B64" | base64 -d | $SUDO tee "$RUNNER" >/dev/null
$SUDO chmod 700 "$RUNNER"
trap '$SUDO rm -f "$RUNNER"' EXIT
cd "$SITE_ROOT"
$SUDO env SITE_USER="$SITE_USER" SITE_ROOT="$SITE_ROOT" DOMAIN="$DOMAIN" BRANCH="$BRANCH" APP_DIR="$APP_DIR" BACKEND_DIR="$BACKEND_DIR" PORT="$PORT" bash "$RUNNER"
echo "Deployment script finished"`,
            ),
        });
    } else {
        phases.push({
            title: "Running the deployment script",
            script: shellScript(
                { ...base, SCRIPT_B64: Buffer.from(runner, "utf8").toString("base64") },
                `${phpCheck}
RUNNER="/home/$SITE_USER/.deploy-$SITE_USER.sh"
printf %s "$SCRIPT_B64" | base64 -d | $SUDO tee "$RUNNER" >/dev/null
$SUDO chown "$SITE_USER:$SITE_USER" "$RUNNER"
$SUDO chmod 700 "$RUNNER"
cd "$SITE_ROOT"
as_user env SITE_ROOT="$SITE_ROOT" DOMAIN="$DOMAIN" PHP_VERSION="$PHP_VERSION" BRANCH="$BRANCH" APP_DIR="$APP_DIR" BACKEND_DIR="$BACKEND_DIR" PORT="$PORT" bash "$RUNNER"
echo "Deployment script finished"`,
            ),
        });
    }

    // ---- restart ----
    // Docker sites have no systemd service: the script above already swapped the container.
    const appRuntime = isAppRuntime(runtime) && runtime !== "docker";

    if (appRuntime && s(site.start_command) !== "") {
        phases.push({
            title: "Restarting the app",
            restarts: true,
            // The 503 page first: it is what visitors see while the app restarts.
            script: shellScript(
                { ...base, START_COMMAND: s(site.start_command) },
                `${ERROR_PAGE_FN}\nflux_error_page\n${appRestartScript(site)}`,
            ),
        });
    }

    if (runtime === "php") {
        phases.push({
            title: "Reloading PHP-FPM",
            restarts: true,
            script: shellScript(
                base,
                `${ERROR_PAGE_FN}
flux_error_page
$SUDO systemctl reload "php$PHP_VERSION-fpm"
echo "PHP-FPM reloaded"`,
            ),
        });
    }

    // Docker sites: the container is the whole app, nothing else runs from the folder.
    if (runtime !== "docker") {
        phases.push({
            title: "Restarting the site's other services",
            restarts: true,
            script: shellScript(base, pluginRestartScript(plugins.map((p) => p.plugin))),
        });
    }

    return phases;
}

/**
 * Bash for Go sites, put in front of the deployment script (the default one or
 * the site's own). It wraps `go` so a go.mod that asks for a newer Go than the
 * server has still builds:
 *
 *   - "go 1.27" (a language version, no patch) is not a release name, so a Go
 *     1.21 toolchain fails with "download go1.27: toolchain not available".
 *     The wrapper sets GOTOOLCHAIN=go1.27.0+auto, the first 1.27 release
 *     (what Go 1.22 and later do by themselves).
 *   - Go older than 1.21 (Ubuntu 22.04's package) can't switch toolchains at
 *     all, so the deploy stops with a message instead of a compiler error.
 *
 * The go.mod is looked up from the current folder at every call, so a rollback
 * to an older commit (with a different go line) gets the right toolchain too.
 * A GOTOOLCHAIN set by the script or the environment always wins.
 */
export const GO_TOOLCHAIN_FN = `
flux_ver_lt() { [ "$1" != "$2" ] && [ "$(printf '%s\\n%s\\n' "$1" "$2" | sort -V | head -n 1)" = "$1" ]; }
flux_go_toolchain() {
  local d="$PWD" mod="" need have
  while :; do
    if [ -f "$d/go.mod" ]; then mod="$d/go.mod"; break; fi
    [ "$d" = / ] && break
    d="$(dirname "$d")"
  done
  [ -n "$mod" ] || return 0
  need="$(awk '$1 == "go" && $2 ~ /^[0-9][0-9.]*$/ { print $2; exit }' "$mod")"
  [ -n "$need" ] || return 0
  have="$(GOTOOLCHAIN=local command go env GOVERSION 2>/dev/null | sed 's/^go//; s/[^0-9.].*$//')"
  [ -n "$have" ] || return 0
  flux_ver_lt "$have" "$need" || return 0
  if flux_ver_lt "$have" 1.21; then
    echo "go.mod needs Go $need, but this server has Go $have, which is too old to download a newer toolchain. Install Go again from the server's Packages page (it installs the latest release from go.dev), then deploy again." >&2
    return 1
  fi
  if grep -Eq '^toolchain[[:space:]]+go[0-9]' "$mod"; then return 0; fi
  if [[ "$need" =~ ^[0-9]+\\.[0-9]+$ ]] && ! flux_ver_lt "$need" 1.21; then
    echo "go$need.0+auto"
  fi
}
go() {
  if [ -z "\${GOTOOLCHAIN:-}" ]; then
    local t
    t="$(flux_go_toolchain)" || return 1
    if [ -n "$t" ]; then
      echo "go.mod has a Go language version without a patch release; building with \${t%+auto}. Add a line like \\"toolchain \${t%+auto}\\" to go.mod to choose the release yourself." >&2
      GOTOOLCHAIN="$t" command go "$@"
      return
    fi
  fi
  command go "$@"
}
export -f go flux_go_toolchain flux_ver_lt
`;

/** The deployment script as it is written to the server (the site's own, or the default). */
function runnerFor(site: DeployRow): string {
    const userScript = s(site.deploy_script).trim() !== "" ? s(site.deploy_script) : defaultDeployScript(site);
    const runtime = getType(site.type)?.runtime ?? "static";
    // The ERR trap prints which command failed as the last stderr line, so the
    // failure message names the real culprit (not whatever a tool printed last).
    return (
        `#!/bin/bash
set -eEo pipefail
trap 'echo "Command failed (exit $?): $BASH_COMMAND" >&2' ERR
${runtime === "go" ? GO_TOOLCHAIN_FN : ""}
cd "$SITE_ROOT"
` +
        userScript.replace(/\r\n/g, "\n") +
        "\n"
    );
}

/**
 * Preflight: PHP sites need the chosen PHP version on the server. Say so
 * plainly instead of failing with "php8.x: command not found" mid-script.
 * (Composer is checked by the default script itself, only when it needs it.)
 */
function phpCheckFor(site: DeployRow): string {
    const runtime = getType(site.type)?.runtime ?? "static";
    return runtime === "php" && site.type !== "wordpress"
        ? `
command -v "php$PHP_VERSION" >/dev/null 2>&1 || { echo "PHP $PHP_VERSION is not installed on this server. Install it from the server's Packages page, then deploy again." >&2; exit 1; }`
        : "";
}

function fpmCheckPhase(site: DeployRow, base: Record<string, string>): Phase {
    return {
        title: "Checking PHP-FPM",
        script: shellScript(
            {
                ...base,
                POOL_B64: Buffer.from(fpmPool(site), "utf8").toString("base64"),
                IMPORTED: site.origin === "import" ? "1" : "0",
            },
            `
if [ ! -d "/etc/php/$PHP_VERSION/fpm" ]; then
  echo "PHP-FPM $PHP_VERSION is not installed on this server. Install PHP $PHP_VERSION from the server's Packages page, then deploy again." >&2
  exit 1
fi
POOL="/etc/php/$PHP_VERSION/fpm/pool.d/$SITE_USER.conf"
CREATED=0
# An imported site is served by the pool it came with (its nginx file says
# which). Writing a pool here and restarting PHP-FPM would also restart every
# other site on the server, so it is only reported.
if [ ! -f "$POOL" ] && [ "$IMPORTED" = "1" ]; then
  echo "No Flux pool for $SITE_USER; this imported site keeps using the PHP-FPM pool it came with."
elif [ ! -f "$POOL" ]; then
  printf %s "$POOL_B64" | base64 -d | $SUDO tee "$POOL" >/dev/null
  CREATED=1
  echo "Created the PHP-FPM pool for $SITE_USER"
fi
$SUDO "php-fpm$PHP_VERSION" -t
if [ "$CREATED" = "1" ]; then
  $SUDO systemctl restart "php$PHP_VERSION-fpm"
fi
echo "--- PHP-FPM sockets"
ls -l /run/php/ 2>&1 || true
echo "--- recent nginx errors"
$SUDO tail -n 15 /var/log/nginx/error.log 2>&1 || true`,
        ),
    };
}

// =====================================================================
// Zero-downtime deploys (see ZeroDowntime.ts for the whole picture)
// =====================================================================

/** .env path relative to the release root, or "" when the type has none. */
function envRelFor(site: DeployRow): string {
    const dir = envDirFor(site);
    if (dir === null) return "";
    return dir ? `${dir.replace(/\/+$/, "")}/.env` : ".env";
}

const mb = (bytes: number) => Math.round(bytes / (1024 * 1024));

/**
 * The phases of a zero-downtime deploy (or of a rollback to a kept release).
 * Before "Switching" nothing the visitors use has changed; a failure or a
 * cancel only removes what this deploy created (onFailure).
 */
export function zeroDowntimePlan(o: {
    site: DeployRow;
    source: { kind: string; token: string } | null;
    plugins: PluginUse[];
    deploymentId: number;
    rollbackTo: string;
    self: boolean;
}): Plan {
    const site = o.site as unknown as ZdSite;
    const runtime = getType(site.type)?.runtime ?? "static";
    const slots = usesSlots(site);
    const layout = zdLayout(site);
    const rid = o.rollbackTo || releaseIdFor(o.deploymentId);
    const vars: Record<string, string> = { ...zdVars(site), RELEASE: `${layout.releases}/${rid}`, RELEASE_ID: rid };
    const user = site.isolated_user;

    // What we learn along the way.
    const st = {
        previous: "", // folder serving when the deploy started
        liveSlot: null as Slot | null, // null: the classic app-<user> service (or nothing)
        liveUnit: "",
        slot: "blue" as Slot,
        // Until then "slot" may be the live one: a deploy that fails earlier (its backup, fetching the code) must not touch it.
        slotChosen: false,
        port: 0,
        switched: false,
    };

    const record = async (patch: Record<string, unknown>) => {
        try {
            await Deployment.update(o.deploymentId, patch);
        } catch (err) {
            console.error(`Couldn't update deployment ${o.deploymentId}:`, err);
        }
    };

    /** Saves which slot and release are live. Retried once: the next deploy relies on it (and re-checks nginx anyway). */
    const markLive = async () => {
        const patch = { zd_active_slot: slots ? st.slot : null, zd_active_release: rid };
        try {
            await Site.update(site.id, patch);
        } catch {
            try {
                await Site.update(site.id, patch);
            } catch (err) {
                console.error(`Couldn't record the live release of site ${site.id}:`, err);
            }
        }
        if (slots) {
            try {
                await setInstanceStatus(site.id, st.slot, "active");
                if (st.liveSlot) await setInstanceStatus(site.id, st.liveSlot, "draining");
            } catch (err) {
                console.error(`Couldn't update the instances of site ${site.id}:`, err);
            }
        }
    };

    const phases: Phase[] = [];

    // ---- 1. a new release (or the release to roll back to) ----
    phases.push({
        title: o.rollbackTo ? `Checking release ${rid}` : "Fetching the code into a new release",
        stage: "preparing",
        run: async (api) => {
            await record({ strategy: "zero_downtime", release_id: rid });
            for (const w of scriptWarnings(site)) api.say(`WARNING: ${w}`);

            let result: SshResult;
            if (o.rollbackTo) {
                result = await api.must(zdScripts.rollbackCheck(vars), "Checking the release");
            } else {
                if (!o.source) throw new Error("The site has no source control connection to fetch the code from.");
                const host = o.source.kind === "gitlab" ? "gitlab.com" : "github.com";
                result = await api.must(
                    zdScripts.prepare({
                        ...vars,
                        GIT_USER: o.source.kind === "gitlab" ? "oauth2" : "x-access-token",
                        GIT_TOKEN: o.source.token,
                        PUBLIC_URL: `https://${host}/${site.repository}.git`,
                    }),
                    "Fetching the code",
                );
                await api.saveCommit(result.stdout);
            }

            st.previous = readMarker(result.stdout, "PREVIOUS");
            await record({ previous_release_id: st.previous.split("/").pop() ?? "" });

            if (!slots) return;

            // Which instance serves now: nginx's upstream file is the truth (the database could be stale).
            const upstreamPort = Number(readMarker(result.stdout, "UPSTREAM")) || 0;
            const live = (await instancesOf(site.id)).find(
                (r) => Number(r.port) === upstreamPort && (r.slot === "blue" || r.slot === "green"),
            );
            if (live) {
                st.liveSlot = live.slot as Slot;
                st.liveUnit = `app-${user}-${live.slot}`;
            } else if (!upstreamPort || upstreamPort === Number(site.port)) {
                st.liveUnit = `app-${user}`;
            } else {
                api.say(`NOTE: nginx sends this site to port ${upstreamPort}, which isn't a Flux instance. The new version replaces it; stop whatever runs there yourself.`);
            }
            if ((s(site.zd_active_slot) || null) !== st.liveSlot) {
                api.say(`NOTE: the live instance is ${st.liveSlot ?? "the classic app service"} (the records said ${s(site.zd_active_slot) || "the classic app service"}). Using what nginx says.`);
                try {
                    await Site.update(site.id, { zd_active_slot: st.liveSlot });
                } catch {}
            }
            st.slot = st.liveSlot === "blue" ? "green" : "blue";
            st.slotChosen = true;
        },
    });

    if (!o.rollbackTo) {
        // ---- 2. shared files and .env ----
        const envText = deployEnv(o.site, o.plugins).text;
        phases.push({
            title: "Linking shared files",
            stage: "installing",
            run: async (api) => {
                await api.must(
                    zdScripts.link({
                        ...vars,
                        PREV: st.previous,
                        SHARED_PATHS: sharedPathsOf(site).join("\n"),
                        ENV_REL: envRelFor(o.site),
                        ...envVars(o.site, envText),
                    }),
                    "Linking shared files",
                );
            },
        });

        // ---- 3. build ----
        if (runtime === "php") phases.push({ ...fpmCheckPhase(o.site, { ...vars, PORT: vars.LEGACY_PORT }), stage: "installing" });

        const runner = runnerFor(o.site);
        const assets = assetDirsOf(site);
        phases.push({
            title: "Building the new release",
            stage: "building",
            run: async (api) => {
                await api.must(
                    shellScript(
                        {
                            ...vars,
                            PREVIOUS_DIR: st.previous,
                            ASSET_DIRS: assets.join(" "),
                            SCRIPT_B64: Buffer.from(runner, "utf8").toString("base64"),
                            CARRY_B64: Buffer.from(CARRY_ASSETS, "utf8").toString("base64"),
                        },
                        `${phpCheckFor(o.site)}
echo "Building in $RELEASE. The live site keeps running the previous release meanwhile."
RUNNER="/home/$SITE_USER/.deploy-$SITE_USER.sh"
printf %s "$SCRIPT_B64" | base64 -d | $SUDO tee "$RUNNER" >/dev/null
$SUDO chown "$SITE_USER:$SITE_USER" "$RUNNER"
$SUDO chmod 700 "$RUNNER"
cd "$RELEASE"
as_user env SITE_ROOT="$RELEASE" RELEASE_DIR="$RELEASE" SHARED_DIR="$SHARED" PREVIOUS_DIR="$PREVIOUS_DIR" LIVE_DIR="$LIVE" FLUX_CACHE_DIR="$CACHE" DOMAIN="$DOMAIN" PHP_VERSION="$PHP_VERSION" BRANCH="$BRANCH" APP_DIR="$APP_DIR" BACKEND_DIR="$BACKEND_DIR" PORT="$LEGACY_PORT" bash "$RUNNER"
echo "Deployment script finished"
# A database file inside the release is replaced by a fresh one on every deploy
# (shared paths are links, which find doesn't follow, so shared files never show).
DBF="$(find "$RELEASE" -maxdepth 4 \\( -name node_modules -o -name target -o -name vendor -o -name .git -o -name tests -o -name test \\) -prune -o -type f \\( -name '*.sqlite' -o -name '*.sqlite3' -o -name '*.db' \\) -print 2>/dev/null | head -n 3 | sed "s|^$RELEASE/||" || true)"
if [ -n "$DBF" ]; then
  for F in $DBF; do
    D="$(dirname "$F")"; if [ "$D" = "." ]; then D="$F"; fi
    echo "WARNING: $F is a database file inside the release, so every deploy starts with a new copy (and older data is lost when old releases are removed). If the app writes to it, add $D to the shared paths in the zero-downtime settings."
  done
fi
if [ -n "$ASSET_DIRS" ] && [ -n "$PREVIOUS_DIR" ]; then
  printf %s "$CARRY_B64" | base64 -d | as_user env RELEASE_DIR="$RELEASE" RELEASE_ID="$RELEASE_ID" PREVIOUS_DIR="$PREVIOUS_DIR" FLUX_META="$META" ASSET_DIRS="$ASSET_DIRS" APP_DIR="$APP_DIR" WEB_DIR="$WEB_DIR" bash -s
fi`,
                    ),
                    "Building the new release",
                );
            },
        });
    }

    // ---- 4. start the idle instance next to the live one ----
    if (slots) {
        phases.push({
            title: "Starting the new version next to the live one",
            stage: "starting",
            run: async (api) => {
                let stopFirst = "";

                // Two copies of the app need roughly twice the memory. Without it, fall
                // back to stopping the live one first (a short gap, the build is done).
                // Never for the deployer itself: stopping it would end this very deploy.
                if (st.liveUnit && !o.self) {
                    const mem = await api.exec(zdScripts.memory({ ...vars, LIVE_UNIT: st.liveUnit }), "Checking memory");
                    const [availKb, liveBytes] = readMarker(mem.stdout, "MEM").split(" ").map((n) => Number(n) || 0);
                    if (availKb > 0 && liveBytes > 0) {
                        const free = availKb * 1024;
                        const need = liveBytes * 1.2 + 64 * 1024 * 1024;
                        if (free < need) {
                            stopFirst = st.liveUnit;
                            api.say(
                                `WARNING: ${mb(free)} MB of memory is free and the live version uses ${mb(liveBytes)} MB, not enough to run both at once. Falling back to a quick restart for this deploy: the live version stops just before the new one starts, so visitors may see errors for a few seconds. Add memory (or swap) to keep deploys seamless.`,
                            );
                        } else {
                            api.say(`Memory: ${mb(free)} MB free, the live version uses ${mb(liveBytes)} MB.`);
                        }
                    }
                }

                // Only the instance nginx sends traffic to is kept. Anything else is
                // left over from an interrupted deploy: free its port, stop its unit.
                let staleUnit = "";
                for (const row of await instancesOf(site.id)) {
                    if (row.slot === st.liveSlot) continue;
                    await releaseInstance(site.id, row.slot);
                    if (row.slot !== st.slot) staleUnit = `app-${user}-${row.slot}`;
                }

                const busy = new Set<number>();
                for (let attempt = 1; attempt <= 5; attempt++) {
                    st.port = await reservePort(site, st.slot, o.deploymentId, rid, busy);
                    await setInstanceStatus(site.id, st.slot, "starting");
                    await record({ slot: st.slot, port: st.port });

                    const result = await api.exec(
                        zdScripts.start(site, {
                            ...vars,
                            SLOT: st.slot,
                            SLOT_PORT: String(st.port),
                            STOP_FIRST: stopFirst,
                            STALE_UNIT: staleUnit,
                            START_COMMAND: s(site.start_command),
                        }),
                        "Starting the new version",
                    );
                    if (result.code === 0) return;

                    if (result.code === 75) {
                        // Something outside Flux holds that port: never touch it, take another.
                        busy.add(st.port);
                        await releaseInstance(site.id, st.slot);
                        api.say(`Port ${st.port} is taken on the server, trying another one.`);
                        st.port = 0;
                        continue;
                    }
                    api.fail(result);
                }
                throw new Error("Five ports in a row were taken on the server. The live version wasn't touched.");
            },
        });
    }

    // ---- 5. switch ----
    const health = healthPathOf(site);
    phases.push({
        title: slots ? "Switching traffic to the new version" : "Switching to the new release",
        stage: "switching",
        noCancel: true,
        run: async (api) => {
            await api.must(
                zdScripts.switch({
                    ...vars,
                    SLOT_PORT: slots ? String(st.port) : "",
                    CHECK_PATH: runtime === "mern" && !health.startsWith("/api") ? "/api/" : health,
                }),
                "Switching traffic",
            );
            st.switched = true;
            await markLive();
        },
    });

    // ---- 6. tidy up (never fails the deploy: the new version is already live) ----
    const pluginScript = pluginRestartScript(o.plugins.map((p) => p.plugin), true);
    phases.push({
        title: "Cleaning up old releases",
        stage: "cleanup",
        noCancel: true,
        restarts: pluginScript !== "",
        run: async (api) => {
            const cleaned = await api.exec(
                zdScripts.cleanup({ ...vars, KEEP_PREVIOUS: st.previous, LARAVEL: site.type === "laravel" ? "1" : "0" }),
                "Cleaning up",
            );
            if (cleaned.code !== 0) api.say("WARNING: cleaning up old releases didn't finish; it is retried on the next deploy.");

            if (pluginScript) {
                api.say("--- Restarting the site's other services");
                const restarted = await api.exec(shellScript(vars, pluginScript), "Restarting the site's other services");
                if (restarted.code !== 0) api.say("WARNING: a plugin service didn't restart cleanly (see above). The site itself is live.");
            }
        },
    });

    // ---- 7. let the previous instance finish, then stop it ----
    if (slots) {
        phases.push({
            title: "Stopping the previous version",
            stage: "draining",
            noCancel: true,
            run: async (api) => {
                const drain = drainSecondsOf(site);
                const result = await api.exec(
                    zdScripts.drain({
                        ...vars,
                        SLOT: st.slot,
                        OLD_UNIT: st.liveUnit,
                        DRAIN: String(o.self ? Math.max(1, drain) : drain),
                        DETACH: o.self ? "1" : "0",
                    }),
                    "Stopping the previous version",
                );
                if (result.code !== 0) api.say(`WARNING: couldn't stop ${st.liveUnit}. It no longer gets traffic; stop it from the terminal if it is still running.`);
                if (st.liveSlot) {
                    try {
                        await releaseInstance(site.id, st.liveSlot);
                    } catch (err) {
                        console.error(`Couldn't free the port of site ${site.id} slot ${st.liveSlot}:`, err);
                    }
                }
                if (o.self) {
                    retiring = true;
                    void lease.release();
                }
            },
        });
    }

    return {
        phases,
        onFailure: async (api) => {
            if (st.switched) return; // the new version is live: nothing to undo

            const result = await api.exec(
                zdScripts.failure({
                    ...vars,
                    SLOT: slots && st.slotChosen ? st.slot : "",
                    SLOT_PORT: slots && st.port ? String(st.port) : "",
                    KEEP_RELEASE: o.rollbackTo ? "1" : "0",
                }),
                "Cleaning up",
            );

            if (readMarker(result.stdout, "LIVE_KEPT") === "1") {
                // The switch went through before the connection dropped.
                st.switched = true;
                await markLive();
                return;
            }
            if (slots && st.slotChosen) {
                try {
                    await releaseInstance(site.id, st.slot);
                } catch (err) {
                    console.error(`Couldn't free the port of site ${site.id} slot ${st.slot}:`, err);
                }
            }
        },
    };
}

// =====================================================================
// Running a deployment
// =====================================================================

class CancelError extends Error {}

interface ActiveRun {
    siteId: number;
    /** Called on SIGTERM/SIGINT: records the deployment as failed right away. */
    interrupt: (reason: string) => Promise<void>;
}

/** Deployments this process is running right now, by deployment id. */
const active = new Map<number, ActiveRun>();

/** Rejects if `work` hasn't settled in `ms`, or when any `extra` promise rejects (a cancel). */
function withDeadline<T>(work: Promise<T>, ms: number, what: string, extra: Promise<never>[] = []): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(
            () => reject(new Error(`"${what}" did not finish within ${Math.round(ms / 60_000)} minutes.`)),
            ms,
        );
    });
    return Promise.race([work, deadline, ...extra]).finally(() => clearTimeout(timer));
}

/** The site's .env as it is on the server, for masking only, or "" (none yet, or it couldn't be read). */
async function readServerEnv(target: Parameters<typeof sshExec>[0], path: string): Promise<string> {
    if (!path) return "";
    try {
        const r = await sshExec(target, shellScript({ ENV_PATH: path }, `$SUDO head -c 262144 "$ENV_PATH" 2>/dev/null || true`), 30_000);
        return r.code === 0 ? r.stdout : "";
    } catch {
        return "";
    }
}

async function execute(deploymentId: number, siteId: number): Promise<void> {
    let log = "";
    let finished = false;
    let earlyDone = false; // self deploy: recorded as success before the restart that ends this process
    let cancelFlag = false;
    let inflight = 0;
    let queue: Promise<void> = Promise.resolve();

    /**
     * Never throws. Saves run one at a time and read `log` when they run, so a
     * late heartbeat can never overwrite the final log with an older one.
     *
     * While the deployment runs, a save stores only the output that is new
     * since the last one (DeployLog chunks) and stamps heartbeat_at, which is
     * what the sweeper watches, at most every BEAT_STAMP_MS. The save that
     * records the outcome (success, failed, cancelled) writes the full log to
     * the deployment and site rows, once, and drops the chunks. Every save
     * tells the live channel that the site changed.
     */
    const chunks = new ChunkWriter(deploymentId, siteId);
    let streamed = 0; // characters of `log` already stored as chunks
    let lastStamp = 0;
    const save = (sitePatch: Record<string, unknown> = {}, depPatch: Record<string, unknown> = {}): Promise<void> => {
        inflight++;
        queue = queue.then(async () => {
            // A self deploy is recorded as a success before the restart that ends
            // this process: from then on, keep the rows' log whole, as it can't be finished later.
            const final = OUTCOMES.has(s(depPatch.status)) || earlyDone;
            try {
                if (final) {
                    const text = clip(log);
                    try {
                        await Site.update(siteId, { ...sitePatch, deploy_log: text });
                    } catch (err) {
                        console.error(`Couldn't save the deploy log for site ${siteId}:`, err);
                        try {
                            if (Object.keys(sitePatch).length > 0) await Site.update(siteId, sitePatch);
                        } catch (err2) {
                            console.error(`Couldn't save the deploy status for site ${siteId}:`, err2);
                        }
                    }

                    try {
                        await Deployment.update(deploymentId, { ...depPatch, log: text, heartbeat_at: nowIso() });
                    } catch (err) {
                        console.error(`Couldn't save deployment ${deploymentId}:`, err);
                        try {
                            await Deployment.update(deploymentId, { ...depPatch, heartbeat_at: nowIso() });
                        } catch (err2) {
                            console.error(`Couldn't save the status of deployment ${deploymentId}:`, err2);
                        }
                    }

                    streamed = log.length;
                    try {
                        await DeployLog.clear(deploymentId);
                    } catch (err) {
                        console.error(`Couldn't clear the streamed log of deployment ${deploymentId}:`, err);
                    }
                    return;
                }

                if (log.length > streamed) {
                    const body = log.slice(streamed);
                    try {
                        await chunks.append(body);
                        streamed += body.length;
                    } catch (err) {
                        console.error(`Couldn't stream the deploy log for site ${siteId}:`, err);
                    }
                }

                if (Object.keys(sitePatch).length > 0) {
                    try {
                        await Site.update(siteId, sitePatch);
                    } catch (err) {
                        console.error(`Couldn't save the deploy status for site ${siteId}:`, err);
                    }
                }

                const now = Date.now();
                if (Object.keys(depPatch).length > 0 || now - lastStamp >= BEAT_STAMP_MS) {
                    lastStamp = now;
                    try {
                        await Deployment.update(deploymentId, { ...depPatch, heartbeat_at: nowIso() });
                    } catch (err) {
                        console.error(`Couldn't save deployment ${deploymentId}:`, err);
                    }
                }
            } finally {
                inflight--;
                void DeployLog.notify(siteId);
            }
        });
        return queue;
    };

    const interrupt = async (reason: string) => {
        if (finished || earlyDone) return;
        finished = true;
        log += `\nFAILED: ${reason}\n`;
        await save({ deploy_status: "failed" }, { status: "failed", finished_at: nowIso() });
    };

    active.set(deploymentId, { siteId, interrupt });

    let beat: ReturnType<typeof setInterval> | undefined;
    let watcher: ReturnType<typeof setInterval> | undefined;
    let plan: Plan | null = null;
    let api: PhaseApi | null = null;
    let current: Phase | null = null;
    let zdd = false;
    // Hides secrets in everything the server prints. Replaced below, before the
    // first command runs, by one that knows this site's token and .env.
    let mask: Mask = createMask([]);

    try {
        const site = (await Site.find(siteId)) as DeployRow | null;
        if (!site) throw new Error("The site no longer exists.");

        const server = (await Server.find(site.server_id)) as
            | { user_id: number; team_id: number | null; host: string; port: number; ssh_user: string; ssh_key: string }
            | null;
        if (!server || (await teamIdOfRow(server)) !== (await teamIdOfRow(site))) {
            throw new Error("The server no longer exists.");
        }

        let source: { kind: string; token: string } | null = null;
        if (Number(site.source_control_id) !== 0) {
            const sc = (await SourceProvider.find(site.source_control_id)) as
                | { user_id: number; team_id?: number | null; kind: string; token: string }
                | null;
            if (!sc || (await teamIdOfRow(sc)) !== (await teamIdOfRow(site))) {
                throw new Error("The source control connection no longer exists.");
            }
            source = { kind: sc.kind, token: CryptoService.decrypt(sc.token) };
        }

        const target = serverTarget(server);
        const tokens = source ? [source.token] : [];
        const savedEnv = s(site.env_content) ? CryptoService.decrypt(s(site.env_content)) : "";
        mask = createMask([savedEnv], tokens);
        const self = isSelfDeploy(site.domain);

        // The deployment row is already "deploying" (the claim did that).
        await save({ deploy_status: "deploying" });

        // Heartbeat: proof of life for the sweeper, and streams the log during long phases.
        beat = setInterval(() => {
            if (!finished && inflight === 0) void save();
        }, HEARTBEAT_MS);

        // Cancel: the controller sets cancel_requested; we notice within a couple of seconds.
        let rejectCancel: (e: Error) => void = () => {};
        const cancelGate = new Promise<never>((_, reject) => {
            rejectCancel = reject;
        });
        cancelGate.catch(() => {}); // never an unhandled rejection when nobody is racing it

        let checking = false;
        let cancelIgnored = false;
        const checkCancel = async () => {
            if (cancelFlag || finished || checking || cancelIgnored) return;
            checking = true;
            try {
                const row = (await Deployment.find(deploymentId)) as DeploymentRow | null;
                if (!row || Number(row.cancel_requested) !== 1) return;

                // Once traffic is switching, stopping halfway would be worse than finishing.
                if (current?.noCancel) {
                    cancelIgnored = true;
                    log += "NOTE: too late to cancel: the new version is going live. The deployment finishes on its own.\n";
                    try {
                        await (Deployment as any).updateWhere({ id: deploymentId }, { cancel_requested: 0 });
                    } catch {}
                    await save();
                    return;
                }

                cancelFlag = true;
                log += "\n==> Cancelling the deployment\n";
                await save();

                try {
                    const killed = await sshExec(target, cancelScript(site), 60_000);
                    const out = mask([killed.stdout, killed.stderr].filter(Boolean).join("\n").trim());
                    if (out) log += out + "\n";
                } catch (err) {
                    log += `Couldn't reach the server to stop the commands: ${err instanceof Error ? err.message : "unknown error"}\n`;
                }
                await save();

                // If the running phase ends by itself (it should, the command was killed), good.
                // If not, stop waiting for it.
                setTimeout(() => rejectCancel(new CancelError("Cancelled.")), CANCEL_GRACE_MS);
            } catch (err) {
                console.error(`Cancel check for deployment ${deploymentId} failed:`, err);
            } finally {
                checking = false;
            }
        };
        watcher = setInterval(() => void checkCancel(), CANCEL_POLL_MS);

        /**
         * One SSH call. Output goes into the log as it arrives, one whole line at a
         * time, so a long step (npm install, composer, a build) shows progress
         * instead of looking frozen. Phases past the point of no return (and the
         * cleanup after a failure) don't race the cancel.
         */
        const runRemote = async (script: string, what: string): Promise<SshResult> => {
            let pending = "";
            let lastFlush = 0;
            const pushLine = (raw: string) => {
                const line = tidyLine(raw);
                if (line !== null) log += mask(line) + "\n";
            };
            const onData = (chunk: string) => {
                pending += chunk;
                const parts = pending.split("\n");
                pending = parts.pop() ?? "";
                for (const part of parts) pushLine(part);

                const now = Date.now();
                if (parts.length > 0 && now - lastFlush >= STREAM_SAVE_MS && inflight === 0) {
                    lastFlush = now;
                    void save();
                }
            };

            const result = await withDeadline(
                sshExec(target, script, DEPLOY_TIMEOUT_MS, { onData }),
                DEPLOY_TIMEOUT_MS + PHASE_GRACE_MS,
                what,
                current?.noCancel ? [] : [cancelGate],
            );
            if (pending) pushLine(pending);
            return result;
        };

        const fail = (result: SshResult): never => {
            if (cancelFlag) throw new CancelError("Cancelled.");
            // Masked first: lastLine cuts long lines, and half a secret wouldn't be recognised.
            const err = mask(result.stderr);
            const out = mask(result.stdout);
            throw new Error(lastLine(err, out) + failureHint(err, out));
        };

        api = {
            exec: runRemote,
            async must(script, what) {
                const result = await runRemote(script, what);
                if (result.code !== 0) fail(result);
                return result;
            },
            fail,
            async saveCommit(stdout) {
                const found = extractCommit(stdout);
                if (!found.sha) return;
                try {
                    await Deployment.update(deploymentId, { commit_sha: found.sha, commit_message: mask(found.message) });
                } catch (err) {
                    console.error(`Couldn't save the commit for deployment ${deploymentId}:`, err);
                }
            },
            say(line) {
                log += mask(line) + "\n";
            },
        };

        // Lines added to the .env on the server aren't saved in Flux, but a build can print them too.
        const serverEnv = await readServerEnv(target, envPathFor(site));
        if (serverEnv) mask = createMask([savedEnv, serverEnv], tokens);

        const installed: PluginUse[] = ((await SitePlugin.where("site_id", siteId).where("status", "installed").get()) as unknown as { plugin: string; config: string }[])
            .map((r) => ({ plugin: r.plugin, port: pluginPort(r.config) }));

        const pinned = deployEnv(site, installed).changed;
        for (const c of pinned) {
            log += c.from
                ? `NOTE: the saved environment has ${c.key}=${c.from}, but this site's plugin service listens on ${c.to}. Deploying with ${c.key}=${c.to}; change it in the saved environment to match.\n`
                : `NOTE: ${c.key} is missing from the saved environment. Deploying with ${c.key}=${c.to}, the port this site's plugin service listens on.\n`;
        }
        if (pinned.length > 0) log += "\n";

        // A rollback is a deployment that switches back to a kept release.
        const row = (await Deployment.find(deploymentId)) as DeploymentRow | null;
        const rollbackTo = s(row?.triggered_by) === "rollback" ? s(row?.release_id) : "";

        zdd = isZeroDowntime(site) && zdSupport(site as unknown as ZdSite).ok;
        if (rollbackTo && !zdd) {
            throw new Error("Zero-downtime deploys are off for this site, so there are no releases to roll back to.");
        }
        if (isZeroDowntime(site) && !zdd) {
            log += `NOTE: zero-downtime deploys are on but can't be used for this site (${zdSupport(site as unknown as ZdSite).reason}). Deploying in place.\n\n`;
        }

        plan = zdd
            ? zeroDowntimePlan({ site, source, plugins: installed, deploymentId, rollbackTo, self })
            : { phases: buildPhases(site, source, installed) };

        // First of all, before anything on the server changes. A rollback only switches code, so it has nothing to save.
        const backup = rollbackTo ? null : await deployBackupOf(siteId, site.server_id);
        if (backup) {
            plan.phases.unshift({
                title: "Backing up before the deploy",
                run: (phaseApi) => runBeforeDeploy(backup, server as unknown as BackupServer, phaseApi),
            });
        }

        if (zdd) {
            log += usesSlots(site as unknown as ZdSite)
                ? "Zero-downtime deploy: the live version keeps serving while the new one is built and checked.\n\n"
                : "Zero-downtime deploy: the new release is built next to the live one, then swapped in at once.\n\n";
        } else {
            await Deployment.update(deploymentId, { strategy: "in_place" }).catch(() => {});
        }

        for (const phase of plan.phases) {
            if (cancelFlag) throw new CancelError("Cancelled.");

            current = phase;
            log += `==> ${phase.title}\n`;
            await save({}, phase.stage ? { stage: phase.stage } : {});

            // Restarting the deployer's own services ends the process that is running this deploy.
            // Record the success first, or the row would be left "deploying" and later swept as failed.
            if (phase.restarts && self && !earlyDone) {
                earlyDone = true;
                log +=
                    "The deployer is restarting itself now. This deployment is recorded as successful before the restart, because the restart ends the process running it. Reload the page in a few seconds.\n";
                await save({ deploy_status: "success", deployed_at: nowIso() }, { status: "success", finished_at: nowIso() });
            }

            const phaseStart = Date.now();

            if (phase.run) {
                try {
                    await phase.run(api);
                } catch (err) {
                    log += "\n";
                    throw err;
                }
            } else {
                const result = await runRemote(phase.script ?? "", phase.title);

                // The pull phase prints the commit it landed on. Save it on the history
                // row (the marker lines were already kept out of the visible log).
                if (phase.capturesCommit && result.code === 0) await api.saveCommit(result.stdout);

                if (result.code !== 0) {
                    log += "\n";
                    await save();
                    fail(result);
                }
            }

            log += `Done in ${Math.max(1, Math.round((Date.now() - phaseStart) / 1000))}s.\n\n`;
            await save();
        }
        current = null;

        finished = true;
        log += zdd ? "Deployed with zero downtime.\n" : "Deployed successfully.\n";
        await save(
            { deploy_status: "success", deployed_at: nowIso() },
            { status: "success", finished_at: nowIso(), ...(zdd ? { stage: "done" } : {}) },
        );
        // Trim the build caches in the background (SiteCache; never fails the deploy).
        setTimeout(() => void SiteCache.afterDeploy(siteId), 5_000).unref?.();
    } catch (err) {
        // Zero-downtime: remove what this deploy created. The previous version never stopped serving.
        if (plan?.onFailure && api && !earlyDone && !finished) {
            current = { title: "Cleaning up", noCancel: true };
            log += "==> Cleaning up (the previous version is still live)\n";
            try {
                await plan.onFailure(api);
            } catch (cleanupErr) {
                log += `Cleanup didn't finish: ${cleanupErr instanceof Error ? mask(cleanupErr.message) : "unknown error"}. It is retried by the next deploy.\n`;
            }
            log += "\n";
        }

        if (finished) return; // interrupted (SIGTERM) and already recorded
        finished = true;

        if (err instanceof CancelError) {
            log += zdd
                ? "\nCANCELLED: the deployment was stopped before going live. Visitors were never affected.\n"
                : "\nCANCELLED: the deployment was stopped. The deploy script rolled back if it was running; the code on the server may be partially updated, so deploy again before relying on it.\n";
            await save({ deploy_status: "cancelled" }, { status: "cancelled", finished_at: nowIso() });
        } else {
            const message = mask(err instanceof Error ? err.message : "Deployment failed.");
            log += `\nFAILED: ${message}\n`;
            if (zdd) log += "The previous version kept serving the whole time.\n";
            await save({ deploy_status: "failed" }, { status: "failed", finished_at: nowIso() });
        }
    } finally {
        finished = true;
        if (beat) clearInterval(beat);
        if (watcher) clearInterval(watcher);
        active.delete(deploymentId);
        // A slot is free: let the next queued deployment start without waiting for the poll.
        SiteDeployer.kick();
    }
}

// =====================================================================
// The queue runner
// =====================================================================

/**
 * Claims a queued deployment. The conditional update (status must still be
 * "queued") is what makes two processes unable to take the same row; after it
 * we read the row back and check it carries OUR runner id.
 */
async function claim(id: number): Promise<boolean> {
    const patch = { status: "deploying", runner: RUNNER_ID, started_at: nowIso(), heartbeat_at: nowIso() };

    try {
        // One UPDATE ... WHERE id = ? AND status = 'queued': only one process can change the row.
        const changed = await Deployment.updateWhere({ id, status: "queued" }, patch);
        if (Number(changed) === 0) return false;
    } catch (err) {
        console.error(
            `Deploy queue: couldn't claim deployment ${id}. Is the migration applied (runner, heartbeat_at columns)?`,
            err,
        );
        return false;
    }

    const row = (await Deployment.find(id)) as DeploymentRow | null;
    if (!row || row.status !== "deploying") return false;

    // Someone else won the race.
    if (row.runner && row.runner !== RUNNER_ID) return false;

    return true;
}

/** Logs once at startup if the deployments table or model doesn't have the queue columns. */
async function selfCheck(): Promise<void> {
    try {
        await (Deployment as any).where("runner", "__check__").get();
        await (Deployment as any).where("heartbeat_at", "__check__").get();
        await (Deployment as any).where("queued_at", "__check__").get();
        await (Deployment as any).where("cancel_requested", 99).get();
        console.log(
            `Deploy queue: runner ${RUNNER_ID} started (runner ${RUNNER_ENABLED ? "on" : "OFF"}, max ${MAX_CONCURRENT} at once, self domain "${process.env.TYLIX_SELF_DOMAIN ?? ""}").`,
        );
    } catch (err) {
        console.error(
            "Deploy queue: the deployments table is missing the queue columns. Run the migration (cancel_requested, runner, queued_at, heartbeat_at). Deploys will stay queued until you do.",
            err,
        );
    }
}

let lastWhy = "";

/** Logs why queued work isn't starting, only when the reason changes (so a stuck queue explains itself). */
function why(reason: string): void {
    if (reason === lastWhy) return;
    lastWhy = reason;
    if (reason) console.log(`Deploy queue: waiting, ${reason}`);
}

let ticking = false;
/** Set in the old instance of the deployer once a zero-downtime deploy of itself has switched: the new instance takes the queue. */
let retiring = false;
let followUpsBroken = false;

/**
 * Auto deploy: a push that arrived while the site was deploying sets
 * sites.auto_deploy_pending (the running deploy may have pulled an older
 * commit). Once nothing is queued or running for that site, queue one more.
 * Never throws: a problem here must not stop the queue.
 */
async function queueAutoDeployFollowUps(): Promise<void> {
    if (followUpsBroken) return;

    let pending: DeployRow[];
    try {
        pending = (await (Site as any).where("auto_deploy_pending", 1).get()) as DeployRow[];
    } catch (err) {
        followUpsBroken = true;
        console.error("Deploy queue: couldn't read sites.auto_deploy_pending. Run `npx tylix migrate`. Auto deploy follow-ups are off until restart.", err);
        return;
    }

    for (const site of pending) {
        try {
            const busy = await Deployment.where("site_id", site.id).whereIn("status", ["queued", "deploying"]).exists();
            if (busy) continue;

            await Site.update(site.id, { auto_deploy_pending: 0 });
            if (Number(site.auto_deploy) !== 1 || s(site.status) !== "ready" || !canDeploy(site)) continue;

            const userId = Number(site.auto_deploy_user_id) || Number(site.user_id);
            const row = await SiteDeployer.enqueue(site.id, userId, "push");
            if (row) console.log(`Deploy queue: queued deployment ${row.id} for a push to ${s(site.domain)} that came in during the last deploy.`);
        } catch (err) {
            console.error(`Deploy queue: couldn't queue the auto deploy follow-up for site ${site.id}:`, err);
        }
    }
}

// Scheduled deploys are checked every SCHEDULE_CHECK_MS, not on every tick.
const SCHEDULE_CHECK_MS = 10_000;
let lastScheduleCheck = 0;
let schedulesBroken = false;

/** Queues the deploys whose scheduled time has come (see ScheduledDeploys.ts). */
async function queueScheduledDeploys(): Promise<void> {
    if (schedulesBroken || Date.now() - lastScheduleCheck < SCHEDULE_CHECK_MS) return;
    lastScheduleCheck = Date.now();
    try {
        // Imported here: ScheduledDeploys is also imported by its routes, and a
        // static import both ways would run this before that file is ready.
        const { ScheduledDeploys } = await import("./ScheduledDeploys.js");
        await ScheduledDeploys.runDue({
            enqueue: (siteId, userId) => SiteDeployer.enqueue(siteId, userId, "schedule"),
            canDeploy,
        });
    } catch (err) {
        const missingTable = /scheduled_deploys/.test(String(err)) && /exist|no such table/i.test(String(err));
        if (missingTable) {
            schedulesBroken = true;
            console.error("Deploy queue: the scheduled_deploys table is missing. Run `npx tylix migrate`. Scheduled deploys are off until restart.");
        } else {
            console.error("Deploy queue: couldn't check scheduled deploys:", err);
        }
    }
}

/** Previews.sync() throttles itself; imported here because Previews imports this file. */
async function syncPreviews(): Promise<void> {
    try {
        const { Previews } = await import("./Previews.js");
        await Previews.sync();
    } catch (err) {
        console.error("Deploy queue: couldn't sweep previews:", err);
    }
}

async function tick(): Promise<void> {
    if (!RUNNER_ENABLED || ticking || retiring || !lease.holding) return;
    ticking = true;

    try {
        // Pushes that came in while their site was deploying get their deploy now.
        await queueAutoDeployFollowUps();
        // Deploys scheduled for now.
        await queueScheduledDeploys();
        // Preview deployments: comments, HTTPS and closed previews (every 15 s).
        await syncPreviews();

        const queued = (await Deployment.query()
            .select("id", "site_id")
            .where("status", "queued")
            .orderBy("id", "ASC")
            .get()) as unknown as DeploymentRow[];
        if (queued.length === 0) {
            why("");
            return;
        }

        const running = (await Deployment.query()
            .select("id", "site_id")
            .where("status", "deploying")
            .get()) as unknown as DeploymentRow[];

        const infoCache = new Map<number, { server_id: number; domain: string } | null>();
        const infoOf = async (siteId: number) => {
            if (!infoCache.has(siteId)) {
                const site = (await Site.query().select("server_id", "domain").where("id", siteId).first()) as {
                    server_id: number;
                    domain: string;
                } | null;
                infoCache.set(siteId, site ? { server_id: Number(site.server_id), domain: s(site.domain) } : null);
            }
            return infoCache.get(siteId) ?? null;
        };

        // What is running right now, anywhere (this process or another).
        const busy: { server_id: number; self: boolean }[] = [];
        for (const r of running) {
            const info = await infoOf(Number(r.site_id));
            if (info) busy.push({ server_id: info.server_id, self: isSelfDeploy(info.domain) });
        }

        let waitingForSelf = false;
        let begun = 0;
        let reason = "";

        for (const cand of queued) {
            if (running.length >= MAX_CONCURRENT) {
                reason = `the safety limit of ${MAX_CONCURRENT} simultaneous deploys is reached`;
                break;
            }

            const info = await infoOf(Number(cand.site_id));
            if (!info) {
                await SiteDeployer.closeOrphan(cand.id, "failed", "FAILED: the site no longer exists.", ["queued"]);
                continue;
            }

            // One deploy of a site at a time, whatever TYLIX_DEPLOY_PER_SERVER allows.
            // An API deploy can queue behind a running one (routes/api-v1.ts).
            if (running.some((r) => Number(r.site_id) === Number(cand.site_id))) {
                reason = `deployment ${cand.id} waits for the running deploy of the same site`;
                continue;
            }

            const self = isSelfDeploy(info.domain);

            if (self) {
                // The deployer restarts itself, so it runs alone and everything else waits for it.
                if (running.length > 0) {
                    waitingForSelf = true;
                    reason = `deployment ${cand.id} is the deployer itself and ${running.length} other deploy(s) are still running`;
                    continue;
                }
            } else {
                if (waitingForSelf) {
                    reason = `deployment ${cand.id} is held so the deployer's own deploy can go first`;
                    continue; // don't let new work starve a queued self deploy
                }
                if (busy.some((b) => b.self)) {
                    reason = `the deployer is deploying itself`;
                    continue;
                }
            }

            if (busy.filter((b) => b.server_id === info.server_id).length >= PER_SERVER) {
                reason = `deployment ${cand.id} waits for another deploy on server ${info.server_id}`;
                continue; // TYLIX_DEPLOY_PER_SERVER at a time on one server
            }

            if (!(await claim(cand.id))) {
                reason = `deployment ${cand.id} could not be claimed (see the errors above)`;
                continue;
            }

            begun++;
            busy.push({ server_id: info.server_id, self });
            running.push(cand);

            void execute(cand.id, Number(cand.site_id)).catch((err) => {
                console.error(`Deployment ${cand.id} crashed:`, err);
            });
        }

        why(begun === 0 ? reason : "");
    } catch (err) {
        console.error("Deploy queue tick failed:", err);
    } finally {
        ticking = false;
    }
}

// =====================================================================
// Public API
// =====================================================================

export class SiteDeployer {
    /**
     * Queues a deployment. Returns the new history row (status "queued").
     * The runner picks it up within a couple of seconds.
     */
    static async enqueue(
        siteId: number,
        userId: number,
        triggeredBy: "" | "push" | "rollback" | "schedule" | "api" = "",
        /** A rollback: the kept release to switch back to, and the commit it was built from. */
        rollback: { releaseId: string; commitSha?: string; commitMessage?: string } | null = null,
        /** The API key that asked for it (triggered_by "api"). */
        extra: { apiKeyId?: number } = {},
    ): Promise<DeploymentRow | null> {
        const site = (await Site.find(siteId)) as DeployRow | null;
        if (!site) return null;

        // Behind a running deploy (an API deploy can queue there), the site still shows that one.
        const running = await Deployment.where("site_id", siteId).where("status", "deploying").exists();
        if (!running) await Site.update(siteId, { deploy_status: "queued", deploy_log: "" });

        const row = (await Deployment.create({
            site_id: siteId,
            user_id: userId,
            team_id: Number(site.team_id),
            status: "queued",
            log: "",
            branch: s(site.branch),
            commit_sha: s(rollback?.commitSha),
            commit_message: s(rollback?.commitMessage),
            ...(rollback ? { release_id: rollback.releaseId, strategy: "zero_downtime" } : {}),
            cancel_requested: 0,
            runner: "",
            queued_at: nowIso(),
            started_at: "",
            finished_at: "",
            heartbeat_at: "",
            ...(triggeredBy ? { triggered_by: triggeredBy } : {}),
            ...(extra.apiKeyId ? { api_key_id: extra.apiKeyId } : {}),
        })) as DeploymentRow | null;

        void DeployLog.notify(siteId);
        SiteDeployer.kick();
        return row;
    }

    /** Backward compatible: queues a deployment as the site's creator. */
    static start(siteId: number): void {
        void (async () => {
            try {
                const site = (await Site.find(siteId)) as DeployRow | null;
                if (site) await SiteDeployer.enqueue(siteId, Number(site.user_id));
            } catch (err) {
                console.error(`Couldn't queue a deploy of site ${siteId}:`, err);
            }
        })();
    }

    /** Wakes the runner now instead of waiting for the next poll. */
    static kick(): void {
        if (RUNNER_ENABLED) setTimeout(() => void tick(), 0);
    }

    /**
     * Closes a queued or running deployment that nothing is working on (or
     * that is being cancelled before it started). `from` limits which statuses
     * may be closed, so a cancel can't close a deployment that just started.
     * Also settles the site's deploy_status. Returns true if it closed one.
     */
    static async closeOrphan(
        deploymentId: number,
        status: "failed" | "cancelled",
        note: string,
        from: string[] = ["queued", "deploying"],
    ): Promise<boolean> {
        try {
            const row = (await Deployment.find(deploymentId)) as DeploymentRow | null;
            if (!row || !from.includes(row.status)) return false;

            const site = (await Site.query()
                .select("id", "deploy_status", "deploy_log")
                .where("id", row.site_id)
                .first()) as { id: number; deploy_status: string; deploy_log: string } | null;
            // A running deployment's log is in its streamed chunks.
            const base = await DeployLog.forDeployment(row, s(site?.deploy_log));
            const log = clip((base ? base + "\n" : "") + note + "\n");

            await Deployment.update(deploymentId, { status, log, finished_at: nowIso() });

            if (site && (site.deploy_status === "queued" || site.deploy_status === "deploying")) {
                await Site.update(site.id, { deploy_status: status, deploy_log: log });
            }
            await DeployLog.clear(deploymentId);
            void DeployLog.notify(Number(row.site_id));

            return true;
        } catch (err) {
            console.error(`Couldn't close deployment ${deploymentId}:`, err);
            return false;
        }
    }

    /**
     * Fails deployments whose process died (no heartbeat for STALE_MS), and
     * resets sites left on "queued"/"deploying" with nothing behind them.
     * Safe to run from any process: a live deploy keeps its heartbeat fresh,
     * and deployments this process is running are skipped outright.
     */
    static async sweepStale(): Promise<number> {
        let closed = 0;

        try {
            const running = (await Deployment.query()
                .select("id", "site_id", "status", "heartbeat_at", "started_at", "queued_at")
                .where("status", "deploying")
                .get()) as unknown as DeploymentRow[];

            for (const row of running) {
                if (active.has(row.id)) continue;

                // Proof of life = the newest of: the deployment's heartbeat, its start, and the site row's
                // own activity while that site is deploying.
                const site = (await Site.query()
                    .select("deploy_status", "updated_at")
                    .where("id", row.site_id)
                    .first()) as { deploy_status: string; updated_at: string } | null;
                const siteBeat = site && site.deploy_status === "deploying" ? parseTime(site.updated_at) : NaN;
                const beat = Math.max(
                    parseTime(row.heartbeat_at) || 0,
                    parseTime(row.started_at) || 0,
                    parseTime(row.queued_at) || 0,
                    Number.isFinite(siteBeat) ? siteBeat : 0,
                );
                if (beat > 0 && Date.now() - beat < STALE_MS) continue;

                // Re-read right before writing: it may have finished a moment ago.
                const fresh = (await Deployment.find(row.id)) as DeploymentRow | null;
                if (!fresh || fresh.status !== "deploying") continue;

                const cancelled = Number(fresh.cancel_requested) === 1;

                // If the last stage was a restart, the deploy most likely worked and the restart ended the process.
                const text = await DeployLog.forDeployment(fresh);
                const stages = text.split("\n").filter((l) => l.startsWith("==> "));
                const lastStage = stages.length > 0 ? stages[stages.length - 1] : "";
                const restartHint = /==> (Restarting|Reloading)/.test(lastStage)
                    ? " The last stage was a restart, so the deploy itself most likely worked and the restart ended the process running it. If this was the deployer's own site, set TYLIX_SELF_DOMAIN so this is recorded as a success."
                    : "";

                const ok = await SiteDeployer.closeOrphan(
                    row.id,
                    cancelled ? "cancelled" : "failed",
                    cancelled
                        ? "CANCELLED: the process running this deployment was gone, so it was closed."
                        : "FAILED: this deployment stopped reporting progress (the app was probably restarted while it ran). Marked as failed automatically." + restartHint,
                    ["deploying"],
                );
                if (ok) closed++;
            }

            // Sites stuck on queued/deploying with no active deployment row behind them.
            const activeRows = (await Deployment.query()
                .select("id", "site_id")
                .whereIn("status", ["queued", "deploying"])
                .get()) as unknown as DeploymentRow[];
            const withWork = new Set(activeRows.map((d) => Number(d.site_id)));

            const sites = (await Site.query()
                .select("id", "deploy_status", "updated_at")
                .whereIn("deploy_status", ["deploying", "queued"])
                .get()) as unknown as { id: number; deploy_status: string; updated_at: string }[];

            for (const site of sites) {
                if (withWork.has(Number(site.id))) continue;

                const age = Date.now() - parseTime(site.updated_at);
                if (Number.isFinite(age) && age < STALE_MS) continue;

                const full = (await Site.query().select("deploy_log").where("id", site.id).first()) as { deploy_log?: string } | null;
                await Site.update(site.id, {
                    deploy_status: "failed",
                    deploy_log: clip(s(full?.deploy_log) + "\nFAILED: this deployment was lost (no record of it was running). Marked as failed automatically.\n"),
                });
                closed++;
                void DeployLog.notify(Number(site.id));
            }

            // Streamed logs of deployments that ended without cleaning up (a crash).
            await DeployLog.pruneOrphans(activeRows.map((d) => Number(d.id)));
        } catch (err) {
            console.error("Stale deploy sweep failed:", err);
        }

        return closed;
    }
}

// =====================================================================
// Background loops
// =====================================================================

async function interruptActive(): Promise<void> {
    const jobs = [...active.values()].map((a) => a.interrupt("The app was restarted while this deployment was running."));
    await Promise.race([Promise.allSettled(jobs), new Promise((resolve) => setTimeout(resolve, 4000))]);
}

let started = false;

/**
 * Unless TYLIX_DEPLOY_RUNNER=off: competes for the deploy-runner lease, and
 * while holding it runs the queue and the sweeper.
 * Importing this file starts them once per process.
 */
export function startDeployRunner(): void {
    if (started) return;
    started = true;

    // TYLIX_DEPLOY_RUNNER=off: this process never runs deploys or sweeps
    // (another process does). Otherwise it competes for the lease.
    if (!RUNNER_ENABLED) return;

    void selfCheck();

    // Renew (or try to take) the lease; the holder starts the queue and the sweeper at once.
    const holdLease = async () => {
        if (retiring) return;
        const had = lease.holding;
        const has = await lease.hold();
        if (has && !had) {
            console.log(`Deploy queue: runner ${RUNNER_ID} holds the deploy-runner lease and runs the queue.`);
            void SiteDeployer.sweepStale();
            void tick();
        } else if (had && !has) {
            console.log(`Deploy queue: runner ${RUNNER_ID} lost the deploy-runner lease; another process runs the queue.`);
        }
    };
    void holdLease();
    const renew = setInterval(() => void holdLease(), LEASE_RENEW_MS);
    renew.unref?.();

    const sweep = setInterval(() => {
        if (lease.holding) void SiteDeployer.sweepStale();
    }, SWEEP_MS);
    sweep.unref?.();

    const poll = setInterval(() => void tick(), POLL_MS);
    poll.unref?.();

    // A clean restart records its running deployments as failed immediately,
    // instead of leaving them for the sweeper, and hands the lease over. We
    // only exit ourselves if nobody else is handling the signal.
    for (const sig of ["SIGTERM", "SIGINT"] as const) {
        process.once(sig, () => {
            void Promise.allSettled([interruptActive(), lease.release()]).finally(() => {
                if (process.listenerCount(sig) === 0) process.exit(0);
            });
        });
    }
}

startDeployRunner();