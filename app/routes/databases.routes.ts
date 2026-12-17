/**
 * Database users and databases on a server (MySQL or PostgreSQL). Team-scoped:
 * anything on another team answers 404. Any member can list; everything else
 * (including viewing a password) needs the admin role.
 *
 * GET    /api/servers/:id/databases       { users, databases, engines } for a server
 * POST   /api/servers/:id/db-users        { name, engine }  create a user (password is generated)
 * POST   /api/servers/:id/databases       { name, db_user_id }  create a database owned by that user
 *                                         (same engine as the user)
 * GET    /api/databases/:id/connection    ?format=  the connection settings, written for one kind
 *                                         of app (DatabaseEnv), and the server's sites to add them to
 * POST   /api/databases/:id/attach        { site_id, format }  merge them into a site's saved
 *                                         environment (written to .env on its next deploy)
 * GET    /api/db-users/:id/password       { password }
 * POST   /api/db-users/:id/password       reset: generates and sets a new password, returns it
 * DELETE /api/db-users/:id                refused while the user still owns databases
 * DELETE /api/databases/:id               drops the database on the server
 *
 * The server is changed first and the row is saved only if that worked, so
 * the list never shows something that doesn't exist.
 *
 * Writes answer 402 while the team is view only (withBillingLock).
 */

import type { Router, TylixRequest, TylixResponse } from "@tylix/core";
import { Server } from "../models/Server.js";
import { DbUser } from "../models/DbUser.js";
import { ServerDatabase } from "../models/ServerDatabase.js";
import { CryptoService } from "../services/CryptoService.js";
import { serverTarget } from "../services/Shell.js";
import { DatabaseManager, generatePassword } from "../services/DatabaseManager.js";
import { Site } from "../models/Site.js";
import { ServerLogService } from "../services/ServerLogService.js";
import { mergeEnv } from "../services/EnvFile.js";
import {
    DB_ENGINES,
    ENV_FORMATS,
    connectionText,
    engineLabel,
    engineOf,
    formatForSiteType,
} from "../services/DatabaseEnv.js";
import {
    checkCharset,
    checkDatabaseName,
    checkDbUserName,
    COLLATIONS,
    DEFAULT_CHARSET,
    DEFAULT_COLLATION,
} from "../validators/DatabaseValidator.js";

import { requireTeam, requireRole } from "../services/TeamScope.js";
import { withBillingLock } from "../services/BillingLock.js";
type Handler = Parameters<Router["post"]>[1];



interface ServerRow {
    id: number;
    user_id: number;
    team_id: number | null;
    host: string;
    port: number;
    ssh_user: string;
    ssh_key: string;
    [key: string]: unknown;
}

interface DbUserRow {
    id: number;
    user_id: number;
    server_id: number;
    name: string;
    host: string;
    password: string;
    engine?: string;
    created_at: string;
    [key: string]: unknown;
}

interface DbRow {
    id: number;
    user_id: number;
    server_id: number;
    db_user_id: number;
    name: string;
    engine?: string;
    created_at: string;
    [key: string]: unknown;
}

const publicUser = (u: DbUserRow) => ({
    id: u.id,
    server_id: u.server_id,
    name: u.name,
    host: u.host,
    engine: engineOf(u.engine),
    created_at: u.created_at,
});

const teamOf = (req: TylixRequest) => Number((req.user as { teamId?: unknown } | undefined)?.teamId);

async function ownedServer(req: TylixRequest, res: TylixResponse): Promise<ServerRow | null> {
    const teamId = requireTeam(req, res);
    if (!teamId) return null;

    const server = (await Server.find(req.params.id)) as ServerRow | null;
    if (!server || Number(server.team_id) !== teamId) {
        res.status(404);
        res.json({ error: "Server not found." });
        return null;
    }
    return server;
}

/** A record belongs to the team of its server. If the server is gone, only its creator may clean it up. */
async function mayTouch(req: TylixRequest, serverId: number, rowUserId: number): Promise<boolean> {
    const server = (await Server.find(serverId)) as ServerRow | null;
    if (server) return Number(server.team_id) === teamOf(req);
    return rowUserId === req.user?.userId;
}

async function ownedDbUser(req: TylixRequest, res: TylixResponse): Promise<DbUserRow | null> {
    const row = (await DbUser.find(req.params.id)) as DbUserRow | null;
    if (!row || !(await mayTouch(req, row.server_id, row.user_id))) {
        res.status(404);
        res.json({ error: "Database user not found." });
        return null;
    }
    return row;
}

/** The server a row belongs to (it may have been removed since). */
async function serverFor(serverId: number, teamId: number): Promise<ServerRow | null> {
    const server = (await Server.find(serverId)) as ServerRow | null;
    return server && Number(server.team_id) === teamId ? server : null;
}

function serverGone(res: TylixResponse) {
    res.status(409);
    return res.json({ error: "The server for this record no longer exists." });
}

function sshFailed(res: TylixResponse, error: string) {
    res.status(502);
    return res.json({ error });
}

export async function routes(router: Router, { auth: baseAuth }: { auth: (handler: Handler) => Handler }) {
    // Every POST, PUT, PATCH and DELETE below answers 402 while the team is view only.
    const auth = withBillingLock(baseAuth);

    // Admin-only: a route registered with write() answers 403 to a plain member.
    const write = (handler: Handler): Handler =>
        auth(async (req, res,next) => {
            if (!requireRole(req as any, res as any, "admin")) return;
            return handler(req, res, next);
        });

    // ---- list ----------------------------------------------------------
    router.get(
        "/api/servers/:id/databases",
        auth(async (req, res) => {
            const server = await ownedServer(req, res);
            if (!server) return;

            const users = ((await DbUser.all()) as DbUserRow[])
                .filter((u) => u.server_id === server.id)
                .sort((a, b) => a.name.localeCompare(b.name));
            const dbs = ((await ServerDatabase.all()) as DbRow[])
                .filter((d) => d.server_id === server.id)
                .sort((a, b) => a.name.localeCompare(b.name));

            const names = new Map(users.map((u) => [u.id, u.name]));

            return res.json({
                users: users.map(publicUser),
                databases: dbs.map((d) => ({
                    id: d.id,
                    name: d.name,
                    db_user_id: d.db_user_id,
                    user_name: names.get(d.db_user_id) ?? "",
                    engine: engineOf(d.engine),
                    charset: String(d.charset ?? ""),
                    collation: String(d.collation ?? ""),
                    created_at: d.created_at,
                })),
                engines: DB_ENGINES,
            });
        }),
    );

    // ---- create user ---------------------------------------------------
    router.post(
        "/api/servers/:id/db-users",
        write(async (req, res) => {
            const server = await ownedServer(req, res);
            if (!server) return;

            const body = (req.body ?? {}) as Record<string, unknown>;
            const name = String(body.name ?? "").trim().toLowerCase();
            const rawEngine = String(body.engine ?? "mysql");
            if (rawEngine !== "mysql" && rawEngine !== "postgres") {
                res.status(422);
                return res.json({ errors: { engine: ["Choose MySQL or PostgreSQL."] } });
            }
            const engine = engineOf(rawEngine);

            const problem = checkDbUserName(name, engine);
            if (problem) {
                res.status(422);
                return res.json({ errors: { name: [problem] } });
            }

            const taken = ((await DbUser.all()) as DbUserRow[]).some(
                (u) => u.server_id === server.id && u.name === name && engineOf(u.engine) === engine,
            );
            if (taken) {
                res.status(422);
                return res.json({ errors: { name: ["A user with that name already exists on this server."] } });
            }

            const password = generatePassword();
            const result = await DatabaseManager.createUser(serverTarget(server), name, password, engine);
            if (!result.ok) return sshFailed(res, result.error);

            const row = (await DbUser.create({
                user_id: req.user?.userId,
                server_id: server.id,
                name,
                host: "localhost",
                password: CryptoService.encrypt(password),
                engine,
            })) as DbUserRow | null;

            if (!row) {
                // The MySQL user exists but we couldn't record it: undo, so nothing is orphaned.
                await DatabaseManager.dropUser(serverTarget(server), name, engine);
                res.status(500);
                return res.json({ error: "Could not save the database user." });
            }

            res.status(201);
            return res.json({ ...publicUser(row), password });
        }),
    );

    // ---- show / reset password ----------------------------------------
    router.get(
        "/api/db-users/:id/password",
        write(async (req, res) => {
            const user = await ownedDbUser(req, res);
            if (!user) return;

            // Users adopted by the server importer may have no known password ("").
            return res.json({ password: user.password ? CryptoService.decrypt(user.password) : "" });
        }),
    );

    router.post(
        "/api/db-users/:id/password",
        write(async (req, res) => {
            const user = await ownedDbUser(req, res);
            if (!user) return;

            const server = await serverFor(user.server_id, teamOf(req));
            if (!server) return serverGone(res);

            const password = generatePassword();
            const result = await DatabaseManager.setPassword(serverTarget(server), user.name, password, engineOf(user.engine));
            if (!result.ok) return sshFailed(res, result.error);

            await DbUser.update(user.id, { password: CryptoService.encrypt(password) });
            return res.json({ password });
        }),
    );

    // ---- delete user ---------------------------------------------------
    router.delete(
        "/api/db-users/:id",
        write(async (req, res) => {
            const user = await ownedDbUser(req, res);
            if (!user) return;

            const owns = ((await ServerDatabase.all()) as DbRow[]).some((d) => d.db_user_id === user.id);
            if (owns) {
                res.status(409);
                return res.json({ error: "This user still owns databases. Delete those databases first." });
            }

            const server = await serverFor(user.server_id, teamOf(req));
            if (server) {
                const result = await DatabaseManager.dropUser(serverTarget(server), user.name, engineOf(user.engine));
                if (!result.ok) return sshFailed(res, result.error);
            }

            await DbUser.delete(user.id);
            res.status(204);
            return res.end();
        }),
    );

    // ---- create database ----------------------------------------------
    router.post(
        "/api/servers/:id/databases",
        write(async (req, res) => {
            const server = await ownedServer(req, res);
            if (!server) return;

            const body = (req.body ?? {}) as Record<string, unknown>;
            const name = String(body.name ?? "").trim().toLowerCase();
            const ownerId = Number(body.db_user_id) || 0;
            const errors: Record<string, string[]> = {};

            // The database is on the owner's engine.
            const owner = ownerId ? ((await DbUser.find(ownerId)) as DbUserRow | null) : null;
            const ownerOk = Boolean(owner && owner.server_id === server.id);
            if (!ownerOk) errors.db_user_id = ["Choose a database user."];
            const engine = engineOf(owner?.engine);

            const problem = checkDatabaseName(name, engine);
            if (problem) {
                errors.name = [problem];
            } else {
                const exists = ((await ServerDatabase.all()) as DbRow[]).some(
                    (d) => d.server_id === server.id && d.name === name && engineOf(d.engine) === engine,
                );
                if (exists) errors.name = [`A ${engineLabel(engine)} database with that name already exists on this server.`];
            }

            // Character set and collation are MySQL's; PostgreSQL databases are UTF8.
            let charset = "UTF8";
            let collation = "";
            if (engine === "mysql") {
                charset = String(body.charset ?? "").trim().toLowerCase() || DEFAULT_CHARSET;
                collation =
                    String(body.collation ?? "").trim().toLowerCase() || (COLLATIONS[charset]?.[0] ?? DEFAULT_COLLATION);
                const charsetProblem = checkCharset(charset, collation);
                if (charsetProblem) errors.collation = [charsetProblem];
            }

            if (Object.keys(errors).length > 0) {
                res.status(422);
                return res.json({ errors });
            }

            const dbUser = owner as DbUserRow;
            const result = await DatabaseManager.createDatabase(
                serverTarget(server),
                name,
                dbUser.name,
                charset,
                collation,
                engine,
            );
            if (!result.ok) return sshFailed(res, result.error);

            const row = (await ServerDatabase.create({
                user_id: req.user?.userId,
                server_id: server.id,
                db_user_id: dbUser.id,
                name,
                charset,
                collation,
                engine,
            })) as DbRow | null;

            if (!row) {
                await DatabaseManager.dropDatabase(serverTarget(server), name, dbUser.name, engine);
                res.status(500);
                return res.json({ error: "Could not save the database." });
            }

            res.status(201);
            return res.json({
                id: row.id,
                name: row.name,
                db_user_id: dbUser.id,
                user_name: dbUser.name,
                engine,
                charset,
                collation,
                password: dbUser.password ? CryptoService.decrypt(dbUser.password) : "",
            });
        }),
    );

    // ---- delete database ----------------------------------------------
    router.delete(
        "/api/databases/:id",
        write(async (req, res) => {
            const row = (await ServerDatabase.find(req.params.id)) as DbRow | null;
            if (!row || !(await mayTouch(req, row.server_id, row.user_id))) {
                res.status(404);
                return res.json({ error: "Database not found." });
            }

            const server = await serverFor(row.server_id, teamOf(req));
            if (server) {
                const owner = (await DbUser.find(row.db_user_id)) as DbUserRow | null;
                const result = await DatabaseManager.dropDatabase(
                    serverTarget(server),
                    row.name,
                    owner?.name ?? null,
                    engineOf(row.engine),
                );
                if (!result.ok) return sshFailed(res, result.error);
            }

            await ServerDatabase.delete(row.id);
            res.status(204);
            return res.end();
        }),
    );

    // ---- connection settings, and adding them to a site ----------------
    router.get(
        "/api/databases/:id/connection",
        write(async (req, res) => {
            const found = await connectionOf(req, res);
            if (!found) return;
            const { db, owner, engine, password } = found;

            const sites = ((await Site.query().select("id", "domain", "type", "server_id", "team_id")
                .where("server_id", db.server_id).where("team_id", teamOf(req)).get()) as unknown as SiteRow[])
                .sort((a, b) => a.domain.localeCompare(b.domain))
                .map((s) => ({ id: s.id, domain: s.domain, type: s.type, format: formatForSiteType(s.type) }));

            const formats = ENV_FORMATS.filter((f) => f.engines.includes(engine));
            const asked = String(req.query?.format ?? "");
            const format = formats.some((f) => f.id === asked) ? asked : "laravel";

            return res.json({
                id: db.id,
                name: db.name,
                user_name: owner.name,
                engine,
                password,
                format,
                formats: formats.map((f) => ({ id: f.id, label: f.label, env: f.env })),
                text: connectionText(format, { engine, database: db.name, user: owner.name, password }),
                sites,
            });
        }),
    );

    router.post(
        "/api/databases/:id/attach",
        write(async (req, res) => {
            const found = await connectionOf(req, res);
            if (!found) return;
            const { db, owner, engine, password } = found;

            if (!password) {
                res.status(409);
                return res.json({ error: `Flux doesn't know ${owner.name}'s password (it was imported). Reset the password first.` });
            }

            const body = (req.body ?? {}) as Record<string, unknown>;
            const site = (await Site.find(Number(body.site_id) || 0)) as SiteRow | null;
            if (!site || site.server_id !== db.server_id || Number(site.team_id) !== teamOf(req)) {
                res.status(422);
                return res.json({ errors: { site_id: ["Choose a site on this server."] } });
            }

            const format = String(body.format ?? "") || formatForSiteType(site.type);
            const def = ENV_FORMATS.find((f) => f.id === format);
            if (!def || !def.env || !def.engines.includes(engine)) {
                res.status(422);
                return res.json({ errors: { format: ["Those settings can't go in a .env file. Copy them instead."] } });
            }

            const lines = connectionText(format, { engine, database: db.name, user: owner.name, password }).split("\n");
            let current = "";
            if (site.env_content) {
                try {
                    current = CryptoService.decrypt(String(site.env_content));
                } catch {
                    res.status(500);
                    return res.json({ error: "The site's saved environment couldn't be read." });
                }
            }
            await Site.update(site.id, { env_content: CryptoService.encrypt(mergeEnv(current, lines)) });

            // Key names only, never values.
            const keys = lines.map((l) => l.slice(0, l.indexOf("=")));
            await ServerLogService.record({
                userId: Number(req.user?.userId),
                teamId: teamOf(req),
                serverId: site.server_id,
                event: "site.deployment_saved",
                level: "warning",
                message: `The ${engineLabel(engine)} database ${db.name} was added to the environment of ${site.domain} (${keys.join(", ")}).`,
            });

            return res.json({ site_id: site.id, domain: site.domain, keys });
        }),
    );
}

interface SiteRow {
    id: number;
    server_id: number;
    team_id: number | null;
    domain: string;
    type: string;
    env_content: string;
    [key: string]: unknown;
}

/** A database the caller may see, its owner and the owner's password ("" when Flux doesn't know it). */
async function connectionOf(req: TylixRequest, res: TylixResponse) {
    const db = (await ServerDatabase.find(req.params.id)) as DbRow | null;
    if (!db || !(await mayTouch(req, db.server_id, db.user_id))) {
        res.status(404);
        res.json({ error: "Database not found." });
        return null;
    }
    const owner = (await DbUser.find(db.db_user_id)) as DbUserRow | null;
    if (!owner) {
        res.status(409);
        res.json({ error: "This database has no owner in Flux, so there are no connection settings to show." });
        return null;
    }
    const password = owner.password ? CryptoService.decrypt(owner.password) : "";
    return { db, owner, engine: engineOf(db.engine), password };
}
