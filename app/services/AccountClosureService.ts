/**
 * Service: AccountClosureService
 *
 * Deactivating and deleting an account (Settings -> Close account).
 *
 * Deactivate (reversible)
 *   users.deactivated_at is set and every session ends. Nothing else
 *   changes: servers, sites, teams and billing stay exactly as they were.
 *   The next successful sign-in (password + code, passkey, or Google /
 *   GitHub) clears it again: reactivateOnSignIn().
 *
 * Delete (after a grace period)
 *   The account is deactivated as above and users.deletion_due_at is set
 *   ACCOUNT_DELETION_GRACE_DAYS ahead (default 14). Signing in before then
 *   cancels the deletion. Once it has passed, the hourly sweep
 *   (app/schedule.ts -> purgeDue) erases:
 *     - every team the user owns, with everything in it (servers, sites,
 *       databases, keys, provider / registrar / source connections...)
 *     - their membership in teams they joined (what they added there stays
 *       with that team, the same as leaving it)
 *     - their sign-in data: sessions, passkeys, two-factor, avatar, social
 *       logins, password resets, invitations addressed to them
 *     - the user row itself
 *   Only this app's database is touched: servers keep running at the cloud
 *   provider and sites keep serving. Invoices and provider payments are kept
 *   (financial records), and so is the admin impersonation audit trail.
 *
 * A deletion is refused (blockers()) while the user owns a team that has
 * other members, or a team whose paid plan still renews. If either becomes
 * true during the grace period anyway (an old invitation accepted), the
 * purge still settles it safely: the team passes to its senior remaining
 * member instead of being deleted, and a still-renewing plan is cancelled
 * at Paystack first (the purge waits for the next sweep if that fails).
 */

import { getStore } from "@tylix/core";
import { User } from "../models/User.js";
import type { UserAttributes } from "../models/User.js";
import { Team } from "../models/Team.js";
import { Alert } from "../models/Alert.js";
import { AlertSetting } from "../models/AlertSetting.js";
import type { TeamAttributes } from "../models/Team.js";
import { TeamMember } from "../models/TeamMember.js";
import type { TeamMemberAttributes } from "../models/TeamMember.js";
import { TeamInvitation } from "../models/TeamInvitation.js";
import { ActivityDismissal } from "../models/ActivityDismissal.js";
import { ScheduledDeploy } from "../models/ScheduledDeploy.js";
import { Site } from "../models/Site.js";
import { SiteInstance } from "../models/SiteInstance.js";
import { Server } from "../models/Server.js";
import { Subscription } from "../models/Subscription.js";
import type { SubscriptionAttributes } from "../models/Subscription.js";
import { AuthSession } from "../models/AuthSession.js";
import { RefreshToken } from "../models/RefreshToken.js";
import { OAuthAccount } from "../models/OAuthAccount.js";
import { UserAvatar } from "../models/UserAvatar.js";
import { UserPasskey } from "../models/UserPasskey.js";
import { UserTwoFactor } from "../models/UserTwoFactor.js";
import { UserSmsTwoFactor } from "../models/UserSmsTwoFactor.js";
import { PasswordReset } from "../models/PasswordReset.js";
import { isoTime } from "../models/AdminImpersonation.js";
import { TeamService } from "./TeamService.js";
import type { TeamRole } from "./TeamService.js";
import { BillingService } from "./BillingService.js";
import { PaystackService } from "./PaystackService.js";
import { authController } from "../controllers/AuthController.js";
import { sendAccountStatusEmail } from "../mail/mailer.js";
import type { AccountStatusKind } from "../mail/AccountStatusMail.js";

const DEFAULT_GRACE_DAYS = 14;
const MAX_GRACE_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
// Long enough for one purge, short enough that a crashed one is retried at the next sweep.
const PURGE_LOCK_MS = 15 * 60 * 1000;

const ROLE_RANK: Record<string, number> = { owner: 3, admin: 2, member: 1 };

export interface OwnedTeamSummary {
    id: number;
    name: string;
    servers: number;
    sites: number;
    other_members: number;
    /** The paid plan that still renews, or null. */
    renewing_plan: string | null;
}

export interface JoinedTeamSummary {
    id: number;
    name: string;
    role: TeamRole;
}

export interface Blocker {
    team_id: number;
    team_name: string;
    /** "members": remove the other members first. "subscription": cancel the plan first. */
    reason: "members" | "subscription";
    message: string;
}

export interface ClosureOverview {
    deactivated_at: string | null;
    deletion_due_at: string | null;
    grace_days: number;
    owned: OwnedTeamSummary[];
    joined: JoinedTeamSummary[];
    blockers: Blocker[];
}

/** Days between a deletion request and the purge. ACCOUNT_DELETION_GRACE_DAYS, 0-90, default 14. */
export function graceDays(): number {
    const raw = process.env.ACCOUNT_DELETION_GRACE_DAYS;
    const n = raw === undefined || raw.trim() === "" ? DEFAULT_GRACE_DAYS : Math.floor(Number(raw));
    if (!Number.isFinite(n) || n < 0) return DEFAULT_GRACE_DAYS;
    return Math.min(n, MAX_GRACE_DAYS);
}

/** "18 December 2026", for emails. */
export function longDate(iso: string): string {
    return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

/** A paid plan that will charge again: subscribed at Paystack and neither cancelled nor set to end. */
function renews(row: SubscriptionAttributes | null): row is SubscriptionAttributes {
    return Boolean(
        row &&
            row.paystack_subscription_code &&
            row.paystack_email_token &&
            row.status !== "canceled" &&
            !Number(row.cancel_at_period_end),
    );
}

/** A stored time in ms (the ORM hands times back as "YYYY-MM-DD HH:MM:SS" UTC), or NaN. */
function timeOf(value: unknown): number {
    const iso = isoTime(value);
    return iso ? Date.parse(iso) : NaN;
}

async function membersOf(teamId: number): Promise<TeamMemberAttributes[]> {
    return (await TeamMember.query().where("team_id", teamId).get()) as TeamMemberAttributes[];
}

type MailConfig = Parameters<typeof sendAccountStatusEmail>[2];

/** The auth controller's mail settings; read from .env (as tylix.config.ts does) in a process without one, like a separate scheduler. */
function mailConfig(): MailConfig {
    try {
        return authController().mailConfig;
    } catch {
        return {
            driver: process.env.MAIL_DRIVER === "smtp" ? "smtp" : "log",
            from: process.env.MAIL_FROM || "noreply@example.com",
            host: process.env.MAIL_HOST || "",
            port: Number(process.env.MAIL_PORT) || 587,
            user: process.env.MAIL_USER || "",
            password: process.env.MAIL_PASSWORD || "",
            secure: process.env.MAIL_SECURE === "true",
        } as MailConfig;
    }
}

/** Sent in the background: a mail failure must never undo or block the change itself. */
function notify(user: { email: string; name?: unknown }, kind: AccountStatusKind, deletionDate?: string): void {
    sendAccountStatusEmail(user, kind, mailConfig(), deletionDate).catch((err: unknown) =>
        console.error(`[account] couldn't send the "${kind}" email:`, err),
    );
}

export class AccountClosureService {
    /** What the Close account page shows: teams that would go or be left, and what stands in the way. */
    static async overview(user: UserAttributes): Promise<ClosureOverview> {
        const owned: OwnedTeamSummary[] = [];
        const joined: JoinedTeamSummary[] = [];

        for (const m of await TeamService.membershipsFor(user.id)) {
            const team = await Team.find(m.team_id);
            if (!team) continue;

            if (Number(team.owner_id) !== Number(user.id)) {
                joined.push({ id: team.id, name: team.name, role: m.role as TeamRole });
                continue;
            }

            const members = await membersOf(team.id);
            const sub = await BillingService.rowOf(team.id);
            owned.push({
                id: team.id,
                name: team.name,
                servers: await Server.query().where("team_id", team.id).count(),
                sites: await Site.query().where("team_id", team.id).count(),
                other_members: members.filter((row) => Number(row.user_id) !== Number(user.id)).length,
                renewing_plan: renews(sub) ? String(sub.plan || "paid") : null,
            });
        }

        return {
            deactivated_at: isoTime(user.deactivated_at),
            deletion_due_at: isoTime(user.deletion_due_at),
            grace_days: graceDays(),
            owned,
            joined,
            blockers: this.blockersFrom(owned),
        };
    }

    static blockersFrom(owned: OwnedTeamSummary[]): Blocker[] {
        const out: Blocker[] = [];
        for (const team of owned) {
            if (team.other_members > 0) {
                const people = team.other_members === 1 ? "1 other member" : `${team.other_members} other members`;
                out.push({
                    team_id: team.id,
                    team_name: team.name,
                    reason: "members",
                    message: `You own ${team.name}, which has ${people}. Remove them first, so nobody loses access to a team that is about to be deleted.`,
                });
            }
            if (team.renewing_plan) {
                out.push({
                    team_id: team.id,
                    team_name: team.name,
                    reason: "subscription",
                    message: `${team.name} is on a paid plan that still renews. Cancel it in Billing first.`,
                });
            }
        }
        return out;
    }

    /** Signs the account out of being usable until the next sign-in. The caller ends the sessions. */
    static async deactivate(user: UserAttributes): Promise<void> {
        await User.update(user.id, { deactivated_at: new Date().toISOString(), deletion_due_at: null });
        notify(user, "deactivated");
    }

    /** Deactivates the account and schedules the purge. Returns when it will happen (ISO). */
    static async scheduleDeletion(user: UserAttributes): Promise<string> {
        const now = Date.now();
        const due = new Date(now + graceDays() * DAY_MS).toISOString();
        await User.update(user.id, { deactivated_at: new Date(now).toISOString(), deletion_due_at: due });
        notify(user, "deletion_scheduled", longDate(due));
        return due;
    }

    /**
     * Called by every sign-in path, right before the session is created.
     * Brings a deactivated account back (and cancels a pending deletion).
     * Returns what happened, so the login page can say so, or null.
     */
    static async reactivateOnSignIn(user: UserAttributes): Promise<"reactivated" | "deletion_cancelled" | null> {
        if (!User.isDeactivated(user) && !user.deletion_due_at) return null;

        const kind = user.deletion_due_at ? "deletion_cancelled" : "reactivated";
        await User.update(user.id, { deactivated_at: null, deletion_due_at: null });
        notify(user, kind);
        return kind;
    }

    /** Purges every account whose grace period has passed. Run by the scheduler. */
    static async purgeDue(): Promise<void> {
        const now = Date.now();
        const rows = (await User.query().whereNotNull("deletion_due_at").get()) as UserAttributes[];

        for (const row of rows) {
            const due = timeOf(row.deletion_due_at);
            if (!Number.isFinite(due) || due > now) continue;

            // Several app processes may run the scheduler: only one purges a given account.
            const key = `account-purge:${row.id}`;
            if ((await getStore().increment(key, { ttlMs: PURGE_LOCK_MS })) !== 1) continue;

            try {
                await this.purge(row.id);
            } catch (error) {
                // Left in place: the next sweep tries again.
                console.error(`[account] purging user ${row.id} failed:`, error instanceof Error ? error.message : error);
            } finally {
                await getStore().delete(key);
            }
        }
    }

    /** Erases one account. Re-reads the user, so a sign-in that cancelled the deletion always wins. */
    static async purge(userId: number): Promise<void> {
        const user = await User.find(userId);
        if (!user || !user.deletion_due_at || !User.isDeactivated(user)) return;
        const due = timeOf(user.deletion_due_at);
        if (!Number.isFinite(due) || due > Date.now()) return;

        // 1. Sessions first, so nothing can act as this user while the rest goes.
        try {
            await authController().auth.revokeAllSessions(user.id);
        } catch {
            // No controller in this process (a bare worker): the rows are deleted below anyway.
        }

        // 2. Teams.
        for (const m of await TeamService.membershipsFor(user.id)) {
            const team = await Team.find(m.team_id);
            if (team && Number(team.owner_id) === Number(user.id)) {
                await this.settleOwnedTeam(team, user.id);
            }
        }
        await TeamMember.query().where("user_id", user.id).delete();
        await TeamService.deleteUnadopted(user.id);

        // 3. Sign-in data and everything else that is only about this person.
        await AuthSession.query().where("user_id", user.id).delete();
        await RefreshToken.query().where("user_id", user.id).delete();
        await OAuthAccount.query().where("user_id", user.id).delete();
        await UserAvatar.query().where("user_id", user.id).delete();
        await UserPasskey.query().where("user_id", user.id).delete();
        await UserTwoFactor.query().where("user_id", user.id).delete();
        await UserSmsTwoFactor.query().where("user_id", user.id).delete();
        await PasswordReset.query().where("email", user.email).delete();
        await TeamInvitation.query().where("email", user.email).delete();

        // 4. The account.
        await User.delete(user.id);
        console.log(`[account] user ${user.id} was deleted (requested deletion, grace period over).`);

        notify(user, "deleted");
    }

    /** Deletes a team the user owns, or hands it on if other people are in it now. */
    static async settleOwnedTeam(team: TeamAttributes, ownerId: number): Promise<void> {
        const others = (await membersOf(team.id))
            .filter((row) => Number(row.user_id) !== Number(ownerId))
            .sort((a, b) => (ROLE_RANK[b.role] ?? 0) - (ROLE_RANK[a.role] ?? 0) || a.id - b.id);

        if (others.length > 0) {
            // Someone joined during the grace period (an invitation accepted).
            // Their work is theirs too: the senior member becomes the owner.
            const heir = others[0];
            await Team.update(team.id, { owner_id: heir.user_id });
            await TeamMember.update(heir.id, { role: "owner" });
            console.log(`[account] team ${team.id} passed from user ${ownerId} to user ${heir.user_id} (owner deleted).`);
            return;
        }

        // Never leave a card being charged for a team that no longer exists.
        // Throws if Paystack refuses: the whole purge then waits for the next sweep.
        const sub = await BillingService.rowOf(team.id);
        if (renews(sub)) {
            await PaystackService.disable(sub.paystack_subscription_code, sub.paystack_email_token);
        }

        const siteIds = (await Site.query().where("team_id", team.id).get()).map((row) => Number(row.id));
        if (siteIds.length > 0) await SiteInstance.query().whereIn("site_id", siteIds).delete();

        await TeamService.deleteOwned(team.id);
        await ScheduledDeploy.query().where("team_id", team.id).delete();
        await Alert.query().where("team_id", team.id).delete();
        await AlertSetting.query().where("team_id", team.id).delete();
        await ActivityDismissal.query().where("team_id", team.id).delete();
        await TeamInvitation.query().where("team_id", team.id).delete();
        await Subscription.query().where("team_id", team.id).delete();
        await TeamMember.query().where("team_id", team.id).delete();
        await Team.delete(team.id);
    }
}
