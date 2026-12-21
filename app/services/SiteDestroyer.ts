/**
 * Deletes a site and everything SiteProvisioner created for it, then its record.
 *
 * Runs in the background (same shape as SiteProvisioner / SiteDeployer):
 *   SiteDestroyer.start(siteId, force)
 *
 * What the provisioner creates, and the step that removes it:
 *   del_docker     the app's container, compose project (containers, networks,
 *                  volumes) and images (docker sites only)
 *   del_services   systemd unit app-<user> (node and mern sites)
 *   del_webserver  /etc/nginx/sites-available|enabled/<domain>.conf and the
 *                  <domain>-access/error logs, then nginx -t + reload
 *   del_php        /etc/php/<ver>/fpm/pool.d/<user>.conf, then reload php-fpm
 *   del_ssl        the Let's Encrypt certificate for <domain>
 *   del_database   wp_<user> database + its MySQL user (WordPress sites)
 *   del_user       the isolated unix user and /home/<user> (site files, the
 *                  .run-<user>.sh runner and the git checkout live in there)
 *   backups        backups that covered the site's files are set up again
 *                  without it; its archives stay, like any backup's files
 *   staging        a staging copy's database copies and their database user
 *                  (StagingCopy.dropData); the live site's are never touched
 *
 * Imported sites (origin "import", see ServerImport) share their unix user
 * with other sites that Flux didn't create, so they get a narrower delete:
 *   del_webserver  only /etc/nginx/sites-available|enabled/<domain>.conf
 *   del_ssl        the Let's Encrypt certificate for <domain>
 *   del_files      only the folder /home/<user>/<domain>
 * The user, its home, crontab, services and PHP-FPM pool stay.
 *
 * Every step tolerates "already gone", so a retry after a partial failure is
 * safe. Each step is its own SSH call so the log shows where it stopped.
 *
 * On failure the site goes to status "delete_failed" with the reason in
 * `error`. `force` skips all server cleanup and only removes the record, for
 * servers that no longer exist or can't be reached.
 *
 * Every value that reaches a shell is re-validated here, even though
 * SiteValidator already checked it when the site was created.
 */

import { Site } from "../models/Site.js";
import { Server } from "../models/Server.js";
import { sshExec } from "./Ssh.js";
import { serverTarget } from "./Shell.js";
import { AutoDeploy, type AutoDeploySite } from "./AutoDeploy.js";
import { SitePlugin } from "../models/SitePlugin.js";
import { SiteInstance } from "../models/SiteInstance.js";
import { SiteHealth } from "../models/SiteHealth.js";
import { dropSite, type BackupServer } from "./BackupInstall.js";
import { Previews } from "./Previews.js";
import { CopyEvents } from "./CopyEvents.js";
import { StagingCopy } from "./StagingCopy.js";
import { teamIdOfRow } from "./TeamScope.js";

interface SiteRow {
    id: number;
    user_id: number;
    team_id?: number | null;
    server_id: number;
    type: string;
    domain: string;
    isolated_user: string;
    log: string;
    origin?: string | null;
    staging_of?: number | null;
    staging_info?: string | null;
}

interface ServerRow {
    id: number;
    user_id: number;
    team_id?: number | null;
    ssh_user: string;
}

const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const USER = /^[a-z][a-z0-9_-]{0,31}$/;
// "www" is here because the default PHP-FPM pool is www.conf and must never be matched.
const RESERVED_USERS = ["root", "www", "www-data", "nginx", "ubuntu", "admin", "tylix", "mysql", "postgres", "redis"];
const LOG_MARK = "\n\n--- Delete ";

/**
 * Removes a docker site's container and everything compose created for it.
 * Names match SiteDeployer: container and compose project app-<user>, images
 * tylix-<user>:new|latest|previous (Dockerfile sites) or app-<user>-<service>
 * (compose builds). The compose project's volumes are deleted too: leaving them
 * would hand the old data to any new site that later reuses the same user name.
 * Skipped without an error if Docker isn't installed or its daemon is stopped.
 */
const DOCKER = String.raw`
[ -n "$U" ] || exit 1
if ! command -v docker >/dev/null 2>&1; then
  echo "docker not installed, skipping"
  exit 0
fi
if ! docker info >/dev/null 2>&1; then
  echo "docker daemon not running, skipping"
  exit 0
fi
NAME="app-$U"
IMAGE="tylix-$U"
ids=$(docker ps -aq --filter "label=com.docker.compose.project=$NAME")
if [ -n "$ids" ]; then
  docker rm -f $ids >/dev/null 2>&1 || true
  echo "removed compose containers"
fi
if docker rm -f "$NAME" >/dev/null 2>&1; then
  echo "removed container $NAME"
fi
nets=$(docker network ls -q --filter "label=com.docker.compose.project=$NAME")
if [ -n "$nets" ]; then
  docker network rm $nets >/dev/null 2>&1 || true
  echo "removed compose networks"
fi
vols=$(docker volume ls -q --filter "label=com.docker.compose.project=$NAME")
if [ -n "$vols" ]; then
  docker volume rm $vols >/dev/null 2>&1 || true
  echo "removed compose volumes"
fi
for t in new latest previous; do
  docker rmi -f "$IMAGE:$t" >/dev/null 2>&1 && echo "removed image $IMAGE:$t" || true
done
imgs=$(docker image ls --format '{{.Repository}}:{{.Tag}}' | grep -E "^$NAME-" || true)
for i in $imgs; do
  docker rmi -f "$i" >/dev/null 2>&1 && echo "removed image $i" || true
done
exit 0
`;

/** Stops and removes the app's systemd unit. */
const SERVICES = String.raw`
[ -n "$U" ] || exit 1
for n in "app-$U.service"; do
  if [ -f "/etc/systemd/system/$n" ]; then
    systemctl stop "$n" >/dev/null 2>&1 || true
    systemctl disable "$n" >/dev/null 2>&1 || true
    rm -f "/etc/systemd/system/$n"
    echo "removed unit $n"
  fi
done
for f in $(grep -lsE -e "^User=$U\$" /etc/systemd/system/*.service 2>/dev/null); do
  n=$(basename "$f")
  # A timer that starts this service (the app-scheduler plugin) goes with it.
  t="$(basename "$n" .service).timer"
  if [ -f "/etc/systemd/system/$t" ]; then
    systemctl disable --now "$t" >/dev/null 2>&1 || true
    rm -f "/etc/systemd/system/$t"
    echo "removed unit $t"
  fi
  systemctl stop "$n" >/dev/null 2>&1 || true
  systemctl disable "$n" >/dev/null 2>&1 || true
  rm -f "$f"
  echo "removed unit $n"
done
rm -rf "/etc/systemd/system/app-$U.service.d" "/etc/systemd/system/app-$U-blue.service.d" "/etc/systemd/system/app-$U-green.service.d"
systemctl daemon-reload >/dev/null 2>&1 || true
systemctl reset-failed >/dev/null 2>&1 || true
exit 0
`;

/** Removes the nginx site and reloads. A failing nginx -t is a real failure: it must not be left broken. */
const WEBSERVER = String.raw`
[ -n "$U" ] && [ -n "$D" ] || exit 1
rm -f "/etc/nginx/sites-enabled/$D.conf" "/etc/nginx/sites-available/$D.conf"
rm -f "/var/log/nginx/$D-access.log" "/var/log/nginx/$D-error.log"
rm -rf "/etc/nginx/tylix-plugins/$D"
rm -f "/etc/nginx/conf.d/tylix-$U-ratelimit.conf"
rm -f "/etc/nginx/conf.d/flux-upstream-$U.conf" "/etc/nginx/.flux-upstream-$U.tmp" "/etc/nginx/.flux-upstream-$U.prev"
for f in $(grep -lsF -e "/home/$U/" /etc/nginx/sites-enabled/* /etc/nginx/sites-available/* 2>/dev/null); do
  rm -f "$f"
  echo "removed nginx file $f"
done
if command -v nginx >/dev/null 2>&1; then
  nginx -t 2>&1 && systemctl reload nginx 2>&1
fi
`;

/** Imported sites: removes only this domain's nginx files (never other files of the same user). */
const IMPORTED_WEBSERVER = String.raw`
[ -n "$D" ] || exit 1
rm -f "/etc/nginx/sites-enabled/$D.conf" "/etc/nginx/sites-available/$D.conf"
rm -rf "/etc/nginx/tylix-plugins/$D"
echo "removed the nginx site $D"
if command -v nginx >/dev/null 2>&1; then
  nginx -t 2>&1 && systemctl reload nginx 2>&1
fi
`;

/** Imported sites: removes only /home/<user>/<domain>. The user and its other folders stay. */
const IMPORTED_FILES = String.raw`
[ -n "$U" ] && [ -n "$D" ] || exit 1
DIR="/home/$U/$D"
if [ -L "$DIR" ]; then
  rm -f "$DIR"
  echo "removed the link $DIR"
elif [ -d "$DIR" ]; then
  rm -rf --one-file-system "$DIR"
  echo "removed $DIR"
else
  echo "$DIR is already gone"
fi
`;

/** Removes the PHP-FPM pool the provisioner wrote (pool.d/<user>.conf) and reloads that PHP version. */
const PHP = String.raw`
[ -n "$U" ] || exit 1
for f in /etc/php/*/fpm/pool.d/"$U".conf; do
  [ -f "$f" ] || continue
  ver=$(echo "$f" | cut -d/ -f4)
  rm -f "$f"
  echo "removed php-fpm pool $f"
  systemctl reload "php$ver-fpm" >/dev/null 2>&1 || systemctl restart "php$ver-fpm" >/dev/null 2>&1 || true
done
exit 0
`;

/** Deletes the Let's Encrypt certificate for the domain, if there is one. */
const SSL = String.raw`
[ -n "$D" ] || exit 1
if command -v certbot >/dev/null 2>&1; then
  certbot delete --cert-name "$D" --non-interactive 2>&1 || true
else
  echo "certbot not installed, skipping"
fi
exit 0
`;

/**
 * Drops the WordPress database and its user, using the same naming as the
 * provisioner: wp_<user with - turned into _>, and the user is wp_ plus the
 * first 28 characters of that. Both names are only [a-z0-9_], so no quoting.
 */
const DATABASE = String.raw`
[ -n "$U" ] || exit 1
if ! command -v mysql >/dev/null 2>&1; then
  echo "mysql not installed, skipping"
  exit 0
fi
SAFE=$(printf %s "$U" | tr '-' '_')
DB_NAME="wp_$SAFE"
DB_USER="wp_$(printf %s "$SAFE" | cut -c1-28)"
mysql -e "DROP DATABASE IF EXISTS $DB_NAME; DROP USER IF EXISTS '$DB_USER'@'localhost'; FLUSH PRIVILEGES;" 2>&1
echo "dropped database $DB_NAME and user $DB_USER"
`;

/** Removes the isolated user and its files. Refuses to touch system accounts. */
const USER_STEP = String.raw`
[ -n "$U" ] || exit 1
if id "$U" >/dev/null 2>&1; then
  UIDN=$(id -u "$U")
  if [ "$UIDN" -lt 1000 ]; then
    echo "refusing to remove $U: it is a system account"
    exit 3
  fi
  pkill -KILL -u "$U" >/dev/null 2>&1 || true
  crontab -r -u "$U" >/dev/null 2>&1 || true
  sleep 1
  userdel -r "$U" 2>&1 || true
fi
rm -rf "/home/$U"
if getent group "$U" >/dev/null 2>&1; then
  groupdel "$U" >/dev/null 2>&1 || true
fi
if id "$U" >/dev/null 2>&1; then
  echo "could not remove user $U"
  exit 1
fi
echo "removed user $U and /home/$U"
`;

/** Single-quotes a string for safe use inside `bash -c`. */
function shq(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

function asRoot(sshUser: string, vars: string, body: string): string {
    const full = `${vars}\n${body}`;
    return sshUser === "root" ? `bash -c ${shq(full)}` : `sudo -n bash -c ${shq(full)}`;
}

function tail(text: string, max = 1500): string {
    const clean = text.trim();
    return clean.length > max ? "…" + clean.slice(-max) : clean;
}

interface Step {
    step: string;
    label: string;
    script: string;
    timeoutMs: number;
    run: boolean;
}

export class SiteDestroyer {
    static start(siteId: number, force = false): void {
        SiteDestroyer.run(siteId, force).catch(async () => {
            try {
                await Site.update(siteId, {
                    status: "delete_failed",
                    error: "Something went wrong while deleting this site.",
                });
            } catch {
                // nothing more we can do
            }
        });
    }

    private static async run(siteId: number, force: boolean): Promise<void> {
        const site = (await Site.find(siteId)) as SiteRow | null;
        if (!site) return;

        const base = String(site.log ?? "").split(LOG_MARK)[0];
        const lines: string[] = [];
        const say = (message: string) => lines.push(message);

        const save = (patch: Record<string, unknown>) =>
            Site.update(site.id, {
                ...patch,
                log: `${base}${LOG_MARK}${new Date().toISOString()} ---\n${lines.join("\n")}`,
            });

        const fail = async (message: string) => {
            say(`FAILED: ${message}`);
            await save({ status: "delete_failed", error: message });
        };

        if (force) {
            say("Forced delete: skipping server cleanup, removing the record only.");
        } else {
            const server = (await Server.find(site.server_id)) as ServerRow | null;

            if (!server) {
                say("The server record no longer exists, so there is nothing to clean up.");
            } else if ((await teamIdOfRow(server)) !== (await teamIdOfRow(site))) {
                return fail('This site\'s server is on a different team, so server cleanup was refused. Use "Delete anyway" to remove just the record.');
            } else {
                const domain = String(site.domain || "");
                const user = String(site.isolated_user || "");

                if (!DOMAIN.test(domain) || !USER.test(user) || RESERVED_USERS.includes(user)) {
                    return fail('The stored domain or user looks invalid, so server cleanup was refused. Use "Delete anyway" to remove just the record.');
                }

                const imported = site.origin === "import";

                if (!imported && user === server.ssh_user) {
                    return fail('This site\'s isolated user is the same as the server\'s SSH user, so server cleanup was refused. Use "Delete anyway" to remove just the record.');
                }

                let target: ReturnType<typeof serverTarget>;
                try {
                    target = serverTarget(server as never);
                } catch {
                    return fail("Couldn't read the stored SSH key for this server.");
                }

                const vars = `U='${user}'; D='${domain}';`;

                const steps: Step[] = imported ? [
                    { step: "del_webserver", label: "Removing the nginx site", script: IMPORTED_WEBSERVER, timeoutMs: 45_000, run: true },
                    { step: "del_ssl", label: "Removing the certificate", script: SSL, timeoutMs: 60_000, run: true },
                    { step: "del_files", label: "Removing the site folder", script: IMPORTED_FILES, timeoutMs: 90_000, run: true },
                ] : [
                    { step: "del_docker", label: "Removing the container", script: DOCKER, timeoutMs: 90_000, run: site.type === "docker" },
                    { step: "del_services", label: "Stopping the app", script: SERVICES, timeoutMs: 45_000, run: true },
                    { step: "del_webserver", label: "Removing the nginx site", script: WEBSERVER, timeoutMs: 45_000, run: true },
                    { step: "del_php", label: "Removing the PHP pool", script: PHP, timeoutMs: 45_000, run: true },
                    { step: "del_ssl", label: "Removing the certificate", script: SSL, timeoutMs: 60_000, run: true },
                    { step: "del_database", label: "Removing the database", script: DATABASE, timeoutMs: 45_000, run: site.type === "wordpress" },
                    { step: "del_user", label: "Removing the user and files", script: USER_STEP, timeoutMs: 90_000, run: true },
                ];

                for (const s of steps) {
                    if (!s.run) continue;

                    await save({ step: s.step });
                    say(`[${s.label}]`);

                    const result = await sshExec(target, asRoot(server.ssh_user, vars, s.script), s.timeoutMs);
                    const output = tail(`${result.stdout}\n${result.stderr}`);
                    if (output) say(output);

                    if (result.code === 255) {
                        return fail('Couldn\'t reach the server over SSH. If the server is gone, use "Delete anyway".');
                    }

                    if (result.code !== 0) {
                        return fail(`"${s.label}" failed (exit ${result.code}). Check the log, then retry or use "Delete anyway".`);
                    }
                }

                const problems = await dropSite(site.id, Number(site.server_id), server as unknown as BackupServer).catch((e: Error) => [e.message]);
                if (problems.length) say(`Couldn't update the backups of this site's files (${problems.join("; ")}). Their next runs report it missing.`);

                if (Number(site.staging_of) > 0) {
                    await save({ step: "del_staging" });
                    say("[Removing the copy's databases]");
                    const left = await StagingCopy.dropData(site as never, server as never).catch((e: Error) => [e.message]);
                    say(left.length ? `Couldn't remove some of them (${left.join("; ")}). Delete them on the Database page.` : "Done.");
                }
            }
        }
        if (force) await dropSite(site.id, Number(site.server_id), null).catch(() => []);

        // Remove the repository's webhook while the site still knows its hook id and token.
        await AutoDeploy.disableQuietly(site as unknown as AutoDeploySite);
        // Its previews: the webhook goes now, the previews with the next sweep.
        await Previews.disableQuietly(site as never);

        say("Removing the site record.");
        await SitePlugin.where("site_id", site.id).delete();
        await SiteHealth.where("site_id", site.id).delete();
        for (const row of (await SiteInstance.where("site_id", site.id).get()) as unknown as { id: number }[]) {
            await SiteInstance.delete(row.id);
        }
        await Site.delete(site.id);
        // The live site's Staging / Previews page drops it at once.
        if (Number(site.staging_of)) CopyEvents.notify(site.id, Number(site.staging_of));
    }
}