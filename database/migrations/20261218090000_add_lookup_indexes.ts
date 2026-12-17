import type { Schema } from "@tylix/shared";

// Indexes for the columns Flux looks rows up by. Until now every table had
// only its primary key, so "this team's sites" or "this server's log" read
// the whole table. The auth ones (team_members, refresh_tokens,
// auth_sessions) are read on every signed-in request.
//
// An index that already exists (added by hand) is skipped, so this is safe
// to run on a database someone already tuned.
const INDEXES: [table: string, name: string, columns: string[]][] = [
    ["sites", "sites_team_id_index", ["team_id"]],
    ["sites", "sites_server_id_index", ["server_id"]],
    ["sites", "sites_deploy_status_index", ["deploy_status"]],
    ["deployments", "deployments_site_id_id_index", ["site_id", "id"]],
    ["deployments", "deployments_status_index", ["status"]],
    ["server_logs", "server_logs_server_id_created_at_index", ["server_id", "created_at"]],
    ["server_logs", "server_logs_provision_id_index", ["provision_id"]],
    ["server_logs", "server_logs_team_id_index", ["team_id"]],
    ["site_plugins", "site_plugins_site_id_index", ["site_id"]],
    ["site_plugins", "site_plugins_server_id_index", ["server_id"]],
    ["site_instances", "site_instances_site_id_index", ["site_id"]],
    ["site_instances", "site_instances_deployment_id_index", ["deployment_id"]],
    ["servertasks", "servertasks_server_id_index", ["server_id"]],
    ["server_databases", "server_databases_server_id_index", ["server_id"]],
    ["server_firewall_rules", "server_firewall_rules_server_id_index", ["server_id"]],
    ["server_workers", "server_workers_server_id_index", ["server_id"]],
    ["server_cron_jobs", "server_cron_jobs_server_id_index", ["server_id"]],
    ["server_backups", "server_backups_server_id_index", ["server_id"]],
    ["server_ssh_keys", "server_ssh_keys_server_id_index", ["server_id"]],
    ["db_users", "db_users_server_id_index", ["server_id"]],
    ["provisions", "provisions_team_id_index", ["team_id"]],
    ["provisions", "provisions_server_id_index", ["server_id"]],
    ["servers", "servers_team_id_index", ["team_id"]],
    ["providers", "providers_team_id_index", ["team_id"]],
    ["registrars", "registrars_team_id_index", ["team_id"]],
    ["sourceproviders", "sourceproviders_team_id_index", ["team_id"]],
    ["ssh_keys", "ssh_keys_team_id_index", ["team_id"]],
    ["subscriptions", "subscriptions_team_id_index", ["team_id"]],
    ["invoices", "invoices_team_id_index", ["team_id"]],
    ["team_invitations", "team_invitations_team_id_index", ["team_id"]],
    ["team_members", "team_members_team_id_index", ["team_id"]],
    ["team_members", "team_members_user_id_index", ["user_id"]],
    ["auth_sessions", "auth_sessions_user_id_index", ["user_id"]],
    ["refresh_tokens", "refresh_tokens_user_id_index", ["user_id"]],
    ["oauth_accounts", "oauth_accounts_user_id_index", ["user_id"]],
    ["jobs", "jobs_status_index", ["status"]],
];

const exists = (error: unknown) => /duplicate key name|already exists/i.test(String((error as Error)?.message ?? error));
const missing = (error: unknown) => /doesn't exist|does not exist|no such table|check that column\/key exists|can't drop/i.test(String((error as Error)?.message ?? error));

export const up = async (schema: Schema) => {
    for (const [table, name, columns] of INDEXES) {
        try {
            await schema.raw(`CREATE INDEX ${name} ON ${table} (${columns.join(", ")})`);
        } catch (error) {
            // Already there, or a table this install doesn't have: nothing to do.
            if (!exists(error) && !missing(error)) throw error;
        }
    }
};

export const down = async (schema: Schema) => {
    for (const [table, name] of [...INDEXES].reverse()) {
        try {
            await schema.raw(`DROP INDEX ${name} ON ${table}`);
        } catch (error) {
            if (!missing(error)) throw error;
        }
    }
};
