/**
 * Installs and removes site plugins in the background (same shape as
 * SiteDeployer): SitePluginInstaller.start(siteId, pluginId, "install" | "uninstall").
 *
 * run() never throws. Failures are saved on the site_plugins row.
 * A successful uninstall deletes the row.
 *
 * The server must belong to the same team as the site, like in SiteDeployer.
 */

import { Site } from "../models/Site.js";
import { Server } from "../models/Server.js";
import { SitePlugin } from "../models/SitePlugin.js";
import { CryptoService } from "./CryptoService.js";
import { sshExec } from "./Ssh.js";
import { shellScript, serverTarget } from "./Shell.js";
import { envPathFor, type DeployRow } from "./SiteDeployer.js";
import { getPlugin, type PluginDef, type PluginSite } from "./SitePlugins.js";
import { teamIdOfRow } from "./TeamScope.js";

type Action = "install" | "uninstall";

interface SiteRow extends PluginSite {
    user_id: number;
    team_id: number | null;
    server_id: number;
    app_directory: string;
    env_content: string;
}

interface ServerRow {
    user_id: number;
    team_id: number | null;
    [key: string]: unknown;
}

interface PluginRow {
    id: number;
    site_id: number;
    server_id: number;
    plugin: string;
    config: string;
    [key: string]: unknown;
}

const TIMEOUT_MS = 15 * 60_000;
const MAX_LOG = 50_000;

const clip = (text: string) => (text.length > MAX_LOG ? "[... earlier output trimmed ...]\n" + text.slice(-MAX_LOG) : text);

function lastLine(stderr: string, stdout: string): string {
    const clean = (text: string) =>
        text
            .split("\n")
            .map((l) => l.trim())
            .filter((l) => l !== "" && !l.startsWith("Warning: Permanently added"));

    const err = clean(stderr);
    const lines = err.length > 0 ? err : clean(stdout);
    return (lines[lines.length - 1] ?? "Command failed.").slice(0, 300);
}

export function portOf(row: { config?: unknown } | undefined | null): number {
    try {
        return Number(JSON.parse(String(row?.config || "{}")).port) || 0;
    } catch {
        return 0;
    }
}

function mergeEnv(current: string, incoming: string[]): string {
    const lines = current.replace(/\r\n/g, "\n").split("\n");
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

    for (const line of incoming) {
        const eq = line.indexOf("=");
        if (eq < 1) continue;
        const key = line.slice(0, eq);
        const at = lines.findIndex((l) => l.startsWith(key + "="));
        if (at >= 0) lines[at] = line;
        else lines.push(line);
    }

    return lines.join("\n") + "\n";
}

// Every TCP port listening on the server, with the systemd unit holding it
// ("-" when it isn't a service, or the process couldn't be read).
const LISTENERS_SCRIPT = String.raw`
$SUDO ss -ltnpH 2>/dev/null | while read -r _ _ _ L_ADDR _ L_REST; do
  L_PID="$(echo "$L_REST" | grep -o 'pid=[0-9]*' | head -n 1 | cut -d= -f2 || true)"
  L_UNIT=""
  if [ -n "$L_PID" ]; then
    L_UNIT="$($SUDO sed -n 's#.*/\([^/]*\)\.service$#\1#p' "/proc/$L_PID/cgroup" 2>/dev/null | head -n 1 || true)"
  fi
  [ -n "$L_UNIT" ] || L_UNIT="-"
  echo "$(echo "$L_ADDR" | sed 's/.*://') $L_UNIT"
done | sort -u`;

/**
 * The port a plugin's service gets. The controller picks one that no Flux site
 * or plugin on the server uses, but Flux doesn't see what was set up by hand
 * (another app's Reverb, say), so this also asks the server which ports are
 * listening and skips those, unless the holder is the plugin's own service
 * (a reinstall, or a service of the same name made by hand: it keeps its port).
 */
async function settlePort(
    target: ReturnType<typeof serverTarget>,
    site: SiteRow,
    row: PluginRow,
    def: PluginDef,
): Promise<{ port: number; note: string }> {
    const wanted = portOf(row) || def.port!.start;

    const used = new Set<number>();
    for (const s of (await Site.all()) as { server_id: number; port: number }[]) {
        if (Number(s.server_id) === Number(site.server_id)) used.add(Number(s.port));
    }
    for (const p of (await SitePlugin.all()) as PluginRow[]) {
        if (Number(p.server_id) === Number(site.server_id) && p.id !== row.id) used.add(portOf(p));
    }

    const probe = await sshExec(target, shellScript({}, LISTENERS_SCRIPT), 30_000);
    if (probe.code !== 0) {
        return { port: wanted, note: `WARNING: couldn't list the ports in use on the server, so port ${wanted} is used unchecked.` };
    }
    const held = new Map<number, string>();
    for (const line of String(probe.stdout ?? "").split("\n")) {
        const [port, unit] = line.trim().split(/\s+/);
        if (Number(port) > 0 && !held.has(Number(port))) held.set(Number(port), unit ?? "-");
    }

    const own = def.service?.unit.replace("$SITE_USER", site.isolated_user) ?? "";
    // A service of the plugin's own name that already listens keeps its port
    // (the lowest one it holds: Octane also holds its RPC port, 20000 higher).
    const mine = [...held].filter(([p, unit]) => own && unit === own && !used.has(p)).map(([p]) => p).sort((a, b) => a - b);
    if (mine.length > 0) {
        const port = mine.includes(wanted) ? wanted : mine[0];
        return { port, note: port === wanted ? "" : `${own} already listens on port ${port}; keeping it.` };
    }

    let port = wanted;
    while (port < 65535 && (used.has(port) || held.has(port))) port++;
    if (port === wanted) return { port, note: "" };
    const holder = held.get(wanted);
    const why = holder ? `taken on the server${holder !== "-" ? ` by ${holder}` : ""}` : "used by another site on this server";
    return { port, note: `Port ${wanted} is ${why}, so this plugin uses port ${port}.` };
}

export class SitePluginInstaller {
    static start(siteId: number, pluginId: string, action: Action): void {
        SitePluginInstaller.run(siteId, pluginId, action).catch((err) => {
            console.error(`Plugin ${action} (${pluginId}) for site ${siteId} crashed:`, err);
        });
    }

    static async run(siteId: number, pluginId: string, action: Action): Promise<void> {
        let log = "";
        let rowId = 0;

        const save = async (patch: Record<string, unknown>) => {
            if (!rowId) return;
            try {
                await SitePlugin.update(rowId, { ...patch, log: clip(log) });
            } catch (err) {
                console.error(`Couldn't save plugin state for site ${siteId}:`, err);
            }
        };

        try {
            const site = (await Site.find(siteId)) as SiteRow | null;
            if (!site) return;

            const def = getPlugin(pluginId);
            if (!def) throw new Error("Unknown plugin.");

            const row = ((await SitePlugin.all()) as PluginRow[]).find(
                (r) => Number(r.site_id) === siteId && r.plugin === pluginId,
            );
            if (!row) throw new Error("The plugin record no longer exists.");
            rowId = row.id;

            const server = (await Server.find(site.server_id)) as ServerRow | null;
            if (!server || (await teamIdOfRow(server)) !== (await teamIdOfRow(site))) {
                throw new Error("The server no longer exists.");
            }
            const target = serverTarget(server as never);

            let port = portOf(row);
            if (action === "install" && def.port) {
                const settled = await settlePort(target, site, row, def);
                if (settled.note) log += settled.note + "\n";
                if (settled.port !== port) {
                    port = settled.port;
                    await SitePlugin.update(row.id, { config: JSON.stringify({ port }) });
                }
            }
            const body = action === "install" ? def.install({ site, port }) : def.uninstall({ site, port });

            const vars: Record<string, string> = {
                SITE_USER: site.isolated_user,
                SITE_ROOT: `/home/${site.isolated_user}/${site.domain}`,
                DOMAIN: site.domain,
                PHP_VERSION: String(site.php_version ?? ""),
                APP_DIR: String(site.app_directory ?? ""),
                PORT: String(port),
                RPC_PORT: String(port ? port + 20000 : 0),
                PLUGIN: def.id,
            };

            log += `==> ${action === "install" ? "Installing" : "Removing"} ${def.name}\n`;
            await save({ step: action });

            const result = await sshExec(target, shellScript(vars, body), TIMEOUT_MS);
            const out = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
            if (out) log += out + "\n";

            if (result.code !== 0) {
                throw new Error(lastLine(result.stderr, result.stdout));
            }

            if (action === "uninstall") {
                await SitePlugin.delete(row.id);
                return;
            }

            // Copy generated .env keys (Reverb, Octane) into the saved env, so they show
            // on the Deployment page and are part of what Flux manages. (Deploys keep
            // server-only lines anyway, see EnvFile.ts.) The values are never logged
            // because they can contain secrets.
            if (def.envKeys) {
                const fresh = (await Site.find(siteId)) as SiteRow | null;
                const envPath = fresh ? envPathFor(fresh as unknown as DeployRow) : "";

                if (fresh && envPath && fresh.env_content) {
                    const grep = await sshExec(
                        target,
                        shellScript({ ENV_PATH: envPath, KEYS: def.envKeys }, `$SUDO grep -E "$KEYS" "$ENV_PATH" || true`),
                        30_000,
                    );

                    const incoming = String(grep.stdout ?? "")
                        .split("\n")
                        .map((l) => l.trim())
                        .filter(Boolean);

                    if (grep.code === 0 && incoming.length > 0) {
                        const merged = mergeEnv(CryptoService.decrypt(String(fresh.env_content)), incoming);
                        await Site.update(siteId, { env_content: CryptoService.encrypt(merged) });
                        log += "Copied the generated .env keys into the saved Deployment env.\n";
                    }
                }
            }

            log += "Done.\n";
            await save({ status: "installed", step: "", error: "", installed_at: new Date().toISOString() });
        } catch (err) {
            const message = err instanceof Error ? err.message : "Plugin change failed.";
            log += `\nFAILED: ${message}\n`;
            await save({ status: action === "install" ? "failed" : "remove_failed", error: message.slice(0, 500) });
        }
    }
}