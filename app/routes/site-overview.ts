/**
 * GET /api/site-overview            every site on the team, with what the
 *                                   site lists show beside each one
 * GET /api/site-overview?server_id= only the sites on one server
 *
 * Any member may read it. Nothing secret leaves here: the env file is read
 * on the server only to name the database engine and database, and logs
 * stay out. Used by the Sites page (/sites) and a server's Sites page.
 *
 * Per site:
 *   server      id, name, host and region of the server it runs on
 *   runtime     "PHP 8.3", "Node.js", "Python", ...
 *   database    engine and name, read from the site's env (stored
 *               encrypted; DB_CONNECTION / DB_DATABASE for Laravel,
 *               DATABASE_DRIVER / DATABASE_NAME for Tylix, or DATABASE_URL).
 *               A site whose env Flux doesn't hold falls back to a MySQL
 *               database on its server named after its user or domain.
 *   workers     queue worker processes running in the site's folder or as
 *               its user; scheduler is true when a cron job runs
 *               `schedule:run` as the site's user
 *   deployment  the latest run: status, commit message, start and finish
 *   health      whether it answers (SiteMonitor), or null before the first check
 */

import { latestDeployments } from "../services/LatestDeployments.js";
import type { Router } from "@tylix/core";
import { Site } from "../models/Site.js";
import { Server } from "../models/Server.js";
import { Provision } from "../models/Provision.js";
import { ServerWorker } from "../models/ServerWorker.js";
import { ServerCronJob } from "../models/ServerCronJob.js";
import { ServerDatabase } from "../models/ServerDatabase.js";
import { SiteHealth, type SiteHealthAttributes } from "../models/SiteHealth.js";
import { healthView } from "../services/SiteMonitor.js";
import { CryptoService } from "../services/CryptoService.js";
import { requireTeam } from "../services/TeamScope.js";
import { getType } from "../services/SiteTypes.js";
import { canDeploy, type DeployRow } from "../services/SiteDeployer.js";

type Handler = Parameters<Router["get"]>[1];

type Row = Record<string, unknown>;

const ENGINES: Record<string, string> = {
    mysql: "MySQL",
    mariadb: "MariaDB",
    pgsql: "PostgreSQL",
    postgres: "PostgreSQL",
    postgresql: "PostgreSQL",
    sqlite: "SQLite",
    mongodb: "MongoDB",
    "mongodb+srv": "MongoDB",
    sqlsrv: "SQL Server",
};

const RUNTIMES: Record<string, string> = {
    node: "Node.js",
    python: "Python",
    java: "Java",
    go: "Go",
    ruby: "Ruby",
    dotnet: ".NET",
    rust: "Rust",
    docker: "Docker",
    static: "Static",
};

/** KEY=value pairs from a .env file; quotes and comments are dropped. */
function readEnv(text: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const raw of String(text || "").split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
        if (!m) continue;
        let value = m[2].trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        } else {
            value = value.replace(/\s+#.*$/, "");
        }
        out[m[1]] = value;
    }
    return out;
}

/** The database a site uses, without its host, user or password. */
function databaseOf(envText: string): { engine: string; name: string } {
    const env = readEnv(envText);
    let kind = (env.DB_CONNECTION || env.DATABASE_DRIVER || env.DB_DRIVER || "").toLowerCase();
    let name = env.DB_DATABASE || env.DATABASE_NAME || env.DB_NAME || "";

    const url = env.DATABASE_URL || env.DB_URL || "";
    if (url && (!kind || !name)) {
        const m = /^([a-z0-9+]+):\/\/[^/]*\/([^?#]*)/i.exec(url);
        if (m) {
            kind = kind || m[1].toLowerCase();
            name = name || decodeURIComponent(m[2]);
        }
    }

    const engine = ENGINES[kind] || (kind ? kind.charAt(0).toUpperCase() + kind.slice(1) : "");
    if (engine === "SQLite") name = name.split("/").pop() || name;
    // Never echo something that looks like a secret back to the page.
    if (name.length > 64 || /[\s@:]/.test(name)) name = "";
    return { engine, name };
}

/** The site's env as text. It is stored encrypted, like SiteController's readEnv. */
function envText(site: Row): string {
    const raw = String(site.env_content || "");
    if (!raw) return "";
    try {
        return CryptoService.decrypt(raw);
    } catch {
        return "";
    }
}

/** Names a site's database is likely to have: its user, or its domain's first label. */
function likelyDbNames(site: Row): string[] {
    const user = String(site.isolated_user || "").toLowerCase();
    const domain = String(site.domain || "").toLowerCase();
    const labels = domain.split(".").filter(Boolean);
    const first = labels.length > 2 && ["www", "app", "api"].includes(labels[0]) ? labels[1] : labels[0] || "";
    const clean = (v: string) => v.replace(/[^a-z0-9_]/g, "_");
    return [user, clean(first), clean(domain)].filter((v, i, all) => v && all.indexOf(v) === i);
}

function runtimeOf(site: Row): string {
    const type = getType(String(site.type || ""));
    const runtime = type ? String(type.runtime) : "";
    if (runtime === "php") return "PHP " + String(site.php_version || "").trim();
    return RUNTIMES[runtime] || (type ? type.label : String(site.type || ""));
}

function typeLabel(site: Row): string {
    const type = getType(String(site.type || ""));
    return type ? type.label : String(site.type || "");
}

export async function routes(router: Router, { auth }: { auth: (handler: Handler) => Handler }) {
    router.get(
        "/api/site-overview",
        auth(async (req, res) => {
            const teamId = requireTeam(req as any, res as any);
            if (!teamId) return;

            const onlyServer = Number((req.query as Record<string, unknown> | undefined)?.server_id || 0);

            const [siteRows, serverRows, provisionRows, workerRows, cronRows, dbRows] = await Promise.all([
                Site.query().select([...Site.LIST_COLUMNS, "env_content"] as string[]).where("team_id", teamId).get() as unknown as Promise<Row[]>,
                Server.where("team_id", teamId).get() as unknown as Promise<Row[]>,
                Provision.where("team_id", teamId).get() as unknown as Promise<Row[]>,
                ServerWorker.where("team_id", teamId).get() as unknown as Promise<Row[]>,
                ServerCronJob.where("team_id", teamId).get() as unknown as Promise<Row[]>,
                ServerDatabase.where("team_id", teamId).get() as unknown as Promise<Row[]>,
            ]);

            const sites = siteRows
                .filter((s) => !onlyServer || Number(s.server_id) === onlyServer)
                .sort((a, b) => Number(b.id) - Number(a.id));

            // The latest run per site, in one query, without the log.
            const latestBySite = await latestDeployments(
                sites.map((s) => Number(s.id)),
                ["status", "branch", "commit_sha", "commit_message", "started_at", "finished_at", "created_at"],
            );
            const latest = sites.map((s) => (latestBySite.get(Number(s.id)) ?? null) as Row | null);

            // Staging copies and previews of each live site, from the rows already read.
            const copies = new Map<number, { staging: number; previews: number }>();
            for (const row of siteRows) {
                const of = Number(row.staging_of);
                if (!of) continue;
                const c = copies.get(of) ?? { staging: 0, previews: 0 };
                if (Number(row.preview_number)) c.previews++;
                else c.staging++;
                copies.set(of, c);
            }

            const healthRows = sites.length
                ? ((await SiteHealth.query().whereIn("site_id", sites.map((s) => Number(s.id))).get()) as unknown as SiteHealthAttributes[])
                : [];
            const health = new Map(healthRows.map((h) => [Number(h.site_id), h]));

            const servers = new Map(serverRows.map((s) => [Number(s.id), s]));
            const regions = new Map(
                provisionRows.filter((p) => Number(p.server_id) > 0).map((p) => [Number(p.server_id), String(p.region || "")]),
            );

            const out = sites.map((s, i) => {
                const serverId = Number(s.server_id);
                const server = servers.get(serverId);
                const user = String(s.isolated_user || "");
                const root = `/home/${user}/${String(s.domain || "")}`;

                const workers = workerRows.filter(
                    (w) =>
                        Number(w.server_id) === serverId &&
                        (String(w.directory || "").startsWith(root) || (user !== "" && String(w.ssh_user || "") === user)),
                );
                const scheduler = cronRows.some(
                    (c) =>
                        Number(c.server_id) === serverId &&
                        String(c.ssh_user || "") === user &&
                        /schedule:run|schedule:work/.test(String(c.command || "")),
                );

                const d = latest[i];
                let db = databaseOf(envText(s));
                if (!db.engine) {
                    const names = likelyDbNames(s);
                    const hit = dbRows.find(
                        (r) => Number(r.server_id) === serverId && names.includes(String(r.name || "").toLowerCase()),
                    );
                    if (hit) db = { engine: "MySQL", name: String(hit.name) };
                }

                return {
                    id: Number(s.id),
                    domain: String(s.domain || ""),
                    type: String(s.type || ""),
                    type_label: typeLabel(s),
                    isolated_user: user,
                    origin: String(s.origin || ""),
                    staging_of: Number(s.staging_of) || null,
                    preview_number: Number(s.preview_number) || null,
                    copies: copies.get(Number(s.id)) ?? { staging: 0, previews: 0 },
                    status: String(s.status || ""),
                    repository: String(s.repository || ""),
                    branch: String(s.branch || ""),
                    runtime: runtimeOf(s),
                    database: db,
                    workers: workers.reduce((n, w) => n + Math.max(1, Number(w.processes) || 1), 0),
                    worker_programs: workers.length,
                    scheduler,
                    ssl_mode: String(s.ssl_mode || "none"),
                    ssl_status: String(s.ssl_status || ""),
                    ssl_expires_at: s.ssl_expires_at ? String(s.ssl_expires_at) : "",
                    deploy_status: String(s.deploy_status || ""),
                    deployed_at: s.deployed_at ? String(s.deployed_at) : "",
                    created_at: String(s.created_at || ""),
                    updated_at: String(s.updated_at || ""),
                    can_deploy: canDeploy(s as unknown as DeployRow),
                    health: healthView(health.get(Number(s.id))),
                    server: {
                        id: serverId,
                        name: server ? String(server.name || "") : "",
                        host: server ? String(server.host || "") : "",
                        status: server ? String(server.status || "") : "",
                        region: regions.get(serverId) || "",
                    },
                    deployment: d
                        ? {
                              id: Number(d.id),
                              status: String(d.status || ""),
                              branch: String(d.branch || ""),
                              commit_sha: String(d.commit_sha || "").slice(0, 12),
                              commit_message: String(d.commit_message || "").split("\n")[0].slice(0, 140),
                              started_at: d.started_at ? String(d.started_at) : "",
                              finished_at: d.finished_at ? String(d.finished_at) : "",
                              created_at: String(d.created_at || ""),
                          }
                        : null,
                };
            });

            return res.json(out);
        }),
    );
}
