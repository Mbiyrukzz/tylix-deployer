/**
 * Service: TeamService
 *
 * Every resource in the deployer belongs to a team, and (later) the
 * subscription belongs to the team too. A personal account is just a team
 * with one member.
 *
 * Roles: owner > admin > member. The owner is the billing contact.
 *
 * ensureTeam() creates a personal team lazily the first time a user needs
 * one, so existing users need no backfill and the generated auth code
 * stays untouched. It also stamps team_id onto rows the user created before
 * teams existed (adoptLegacyRows), once per user per server process.
 * Remove that call once every active user has been through it.
 */

import { randomBytes } from "node:crypto";
import { transaction } from "@tylix/orm";
import { Team } from "../models/Team.js";
import type { TeamAttributes } from "../models/Team.js";
import { TeamMember } from "../models/TeamMember.js";
import type { TeamMemberAttributes } from "../models/TeamMember.js";
import { User } from "../models/User.js";
import { BackupStorage } from "../models/BackupStorage.js";
import { ApiKey } from "../models/ApiKey.js";
import { DbUser } from "../models/DbUser.js";
import { Deployment } from "../models/Deployment.js";
import { Provider } from "../models/Provider.js";
import { Provision } from "../models/Provision.js";
import { Registrar } from "../models/Registrar.js";
import { Server } from "../models/Server.js";
import { ServerBackup } from "../models/ServerBackup.js";
import { ServerCronJob } from "../models/ServerCronJob.js";
import { ServerDatabase } from "../models/ServerDatabase.js";
import { ServerFirewallRule } from "../models/ServerFirewallRule.js";
import { ServerLog } from "../models/ServerLog.js";
import { ServerSshKey } from "../models/ServerSshKey.js";
import { ServerTask } from "../models/ServerTask.js";
import { ServerWorker } from "../models/ServerWorker.js";
import { Site } from "../models/Site.js";
import { SitePlugin } from "../models/SitePlugin.js";
import { SourceProvider } from "../models/SourceProvider.js";
import { SshKey } from "../models/SshKey.js";
import { BillingService } from "./BillingService.js";

export type TeamRole = "owner" | "admin" | "member";

export interface TeamContext {
    team: TeamAttributes;
    role: TeamRole;
}

/** The columns of a user that decide their team. */
interface TeamUser {
    id: number;
    name: string;
    current_team_id?: number | null;
    created_at?: string | Date;
}

export interface TeamMemberView {
    id: number;
    name: string;
    email: string;
    role: TeamRole;
    joined_at: string;
    avatar_url: string | null;
}

export interface TeamChoice {
    id: number;
    name: string;
    role: TeamRole;
    current: boolean;
}

interface OwnedRow {
    id: number;
    team_id?: number | null;
}

interface OwnedModel {
    query(): { where(column: string, value: unknown): { get(): Promise<unknown>; delete(): Promise<number> } };
    update(id: number, data: Record<string, unknown>): Promise<unknown>;
    delete(id: number): Promise<unknown>;
}

// Every model whose rows carry user_id + team_id.
const OWNED_MODELS: OwnedModel[] = [
    ApiKey,
    BackupStorage,
    DbUser,
    Deployment,
    Provider,
    Provision,
    Registrar,
    Server,
    ServerBackup,
    ServerCronJob,
    ServerDatabase,
    ServerFirewallRule,
    ServerLog,
    ServerSshKey,
    ServerTask,
    ServerWorker,
    Site,
    SitePlugin,
    SourceProvider,
    SshKey,
].map((model) => model as unknown as OwnedModel);

/** "userId:teamId" pairs already adopted in this process. */
const adopted = new Set<string>();

const ROLE_RANK: Record<TeamRole, number> = { owner: 3, admin: 2, member: 1 };

function slugify(value: string): string {
    const base = value
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 40);
    return base || "team";
}

export class TeamService {
    /** True when `role` is at least `minimum` (owner >= admin >= member). */
    static can(role: TeamRole, minimum: TeamRole): boolean {
        return ROLE_RANK[role] >= ROLE_RANK[minimum];
    }

    static makeSlug(name: string): string {
        return `${slugify(name)}-${randomBytes(3).toString("hex")}`;
    }

    static async membershipsFor(userId: number): Promise<TeamMemberAttributes[]> {
        const rows = (await TeamMember.query().where("user_id", userId).get()) as TeamMemberAttributes[];
        return [...rows].sort((a, b) => a.id - b.id);
    }

    static async membership(teamId: number, userId: number): Promise<TeamMemberAttributes | null> {
        const rows = (await TeamMember.query().where("team_id", teamId).get()) as TeamMemberAttributes[];
        return rows.find((row) => Number(row.user_id) === Number(userId)) ?? null;
    }

    static async createTeam(user: { id: number; name: string }, name: string): Promise<TeamContext> {
        const team = await Team.create({
            name,
            slug: this.makeSlug(name),
            owner_id: user.id,
        });
        if (!team) throw new Error("Failed to create team.");

        await TeamMember.create({ team_id: team.id, user_id: user.id, role: "owner" });
        return { team, role: "owner" };
    }

    /**
     * Stamps team_id onto rows this user created before teams existed.
     * Only rows with no team_id are touched, so it is safe to run repeatedly.
     * Runs once per user per process.
     */
    static async adoptLegacyRows(userId: number, teamId: number): Promise<void> {
        const key = `${userId}:${teamId}`;
        if (adopted.has(key)) return;

        for (const model of OWNED_MODELS) {
            const rows = (await model.query().where("user_id", userId).get()) as OwnedRow[];
            for (const row of rows) {
                if (!row.team_id) {
                    await model.update(row.id, { team_id: teamId });
                }
            }
        }

        adopted.add(key);
    }

    /** The team ensureTeam() picks among the ones this user is in, or null if they have none. */
    private static async findContext(user: TeamUser): Promise<TeamContext | null> {
        const memberships = await this.membershipsFor(user.id);

        // 1. The team they picked. Membership is re-checked every time, so being
        //    removed from a team can never leave them stuck inside it.
        const preferredId = Number(user.current_team_id);
        if (Number.isInteger(preferredId) && preferredId > 0) {
            const m = memberships.find((row) => Number(row.team_id) === preferredId);
            if (m) {
                const team = await Team.find(m.team_id);
                if (team) return { team, role: m.role as TeamRole };
            }
        }

        // 2. No valid pick: prefer a team they were invited into over their personal one.
        let own: TeamContext | null = null;
        for (const m of memberships) {
            const team = await Team.find(m.team_id);
            if (!team) continue;
            const context = { team, role: m.role as TeamRole };
            if (Number(team.owner_id) !== user.id) return context;
            own ??= context;
        }
        return own;
    }

    /**
     * Creates the personal team of a user who has none. A new user's first page
     * sends several requests at once and each of them gets here, possibly in
     * different processes. The lock on the user's row lets them in one at a time:
     * the first creates the team, the others find it when they look again.
     */
    private static async createPersonalTeam(user: TeamUser): Promise<TeamContext> {
        let created = false;
        const context = await transaction(async () => {
            // Must stay the first statement: MySQL fixes what a transaction's plain
            // reads see at the first one, which has to come after the wait for the lock.
            const db = User.getAdapter() as { get(sql: string, params: unknown[]): Promise<TeamUser | null> };
            const row = await db.get("SELECT * FROM users WHERE id = ? FOR UPDATE", [user.id]);
            if (!row) throw new Error("This account no longer exists.");

            const existing = await this.findContext(row);
            if (existing) return existing;

            created = true;
            return this.createTeam(row, row.name?.trim() ? `${row.name.trim()}'s team` : "My team");
        });

        // New accounts get a free trial. A billing problem must never stop a team from being created.
        if (created) {
            try {
                await BillingService.startTrialFor(context.team.id, user);
            } catch (error) {
                console.error("[billing] couldn't start the trial:", error);
            }
        }

        return context;
    }

    /**
     * The team this user is currently working in. The one they switched to
     * (users.current_team_id) wins, as long as they are still a member of it.
     * Otherwise: a team they were invited into, then their personal team,
     * which is created if they have no team at all.
     */
    static async ensureTeam(user: TeamUser): Promise<TeamContext> {
        const context = (await this.findContext(user)) ?? (await this.createPersonalTeam(user));

        // Only a team's owner adopts their old rows; members never do.
        if (context.role === "owner") {
            await this.adoptLegacyRows(user.id, context.team.id);
        }

        return context;
    }

    /** Loads the user and resolves their current team in one call. Null if the user is gone. */
    static async contextFor(userId: number): Promise<TeamContext | null> {
        const user = await User.find(userId);
        if (!user) return null;
        return this.ensureTeam(user);
    }

    /** Every team the user belongs to, for the switcher. `current` marks the active one. */
    static async teamsFor(userId: number): Promise<TeamChoice[]> {
        const ctx = await this.contextFor(userId);
        const memberships = await this.membershipsFor(userId);
        const out: TeamChoice[] = [];

        for (const m of memberships) {
            const team = await Team.find(m.team_id);
            if (!team) continue;
            out.push({
                id: team.id,
                name: team.name,
                role: m.role as TeamRole,
                current: ctx ? team.id === ctx.team.id : false,
            });
        }

        return out;
    }

    /**
     * Makes `teamId` the user's current team. Returns null, and changes nothing,
     * if they aren't a member of it. The membership check is what stops someone
     * from pointing current_team_id at a team that isn't theirs.
     */
    static async switchTeam(userId: number, teamId: number): Promise<TeamContext | null> {
        const m = await this.membership(teamId, userId);
        if (!m) return null;

        const team = await Team.find(teamId);
        if (!team) return null;

        await User.update(userId, { current_team_id: teamId });
        return { team, role: m.role as TeamRole };
    }

    /** Row counts per table for everything a team owns (the invite consent screen shows these). */
    static async ownedCounts(teamId: number): Promise<Record<string, number>> {
        const out: Record<string, number> = {};
        for (const model of OWNED_MODELS) {
            const rows = (await model.query().where("team_id", teamId).get()) as OwnedRow[];
            if (rows.length > 0) out[(model as unknown as { table: string }).table] = rows.length;
        }
        return out;
    }

    /** Restamps every row of one team onto another. Safe to re-run: moved rows no longer match. */
    static async moveOwned(fromTeamId: number, toTeamId: number): Promise<void> {
        for (const model of OWNED_MODELS) {
            const rows = (await model.query().where("team_id", fromTeamId).get()) as OwnedRow[];
            for (const row of rows) {
                await model.update(row.id, { team_id: toTeamId });
            }
        }
    }

    /**
     * Deletes every row a team owns (servers, sites, connections, keys...),
     * only from this app's database: nothing on the servers or at the cloud
     * providers is touched. Used when the team itself is deleted.
     */
    static async deleteOwned(teamId: number): Promise<void> {
        for (const model of OWNED_MODELS) {
            await model.query().where("team_id", teamId).delete();
        }
    }

    /** Deletes rows from before teams existed that were never adopted (no team_id) and belong to this user. */
    static async deleteUnadopted(userId: number): Promise<void> {
        for (const model of OWNED_MODELS) {
            const rows = (await model.query().where("user_id", userId).get()) as OwnedRow[];
            for (const row of rows) {
                if (!row.team_id) await model.delete(row.id);
            }
        }
    }

    static async members(teamId: number): Promise<TeamMemberView[]> {
        const rows = (await TeamMember.query().where("team_id", teamId).get()) as TeamMemberAttributes[];
        const out: TeamMemberView[] = [];

        for (const row of rows) {
            const user = await User.find(row.user_id);
            if (!user) continue;
            out.push({
                id: user.id,
                name: user.name,
                email: user.email,
                role: row.role as TeamRole,
                joined_at: row.created_at,
                avatar_url: User.avatarUrl(user),
            });
        }

        return out.sort(
            (a, b) => ROLE_RANK[b.role] - ROLE_RANK[a.role] || a.name.localeCompare(b.name),
        );
    }
}