import { Model } from "@tylix/orm";

export interface SiteAttributes {
    id: number;
    user_id: number;
    team_id: number;
    server_id: number;
    source_control_id: number;
    type: string;
    domain: string;
    aliases: string;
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
    install_deps: number;
    spa_fallback: number;
    status: string;
    step: string;
    error: string;
    log: string;
    deploy_script: string;
    env_content: string;
    deploy_status: string;
    deploy_log: string;
    deployed_at: string;
    ssl_mode: string;
    ssl_status: string;
    ssl_email: string;
    ssl_error: string;
    ssl_log: string;
    ssl_expires_at: string;
    origin: string;
    auto_deploy: number;
    auto_deploy_user_id: number | null;
    auto_deploy_pending: number;
    auto_deploy_last_at: string | null;
    webhook_secret: string | null;
    webhook_id: string | null;
    zero_downtime: number;
    zd_health_path: string;
    zd_drain_seconds: number;
    zd_shared_paths: string | null;
    zd_active_slot: string | null;
    zd_active_release: string | null;
    cache_auto_clean: number;
    cache_max_mb: number;
    cache_max_age_days: number;
    cache_size_mb: number | null;
    cache_checked_at: string | null;
    cache_cleaned_at: string | null;
    /** A staging copy: the live site it was made from (services/StagingCopy.ts). */
    staging_of: number | null;
    /** A staging copy: JSON StagingCopy.StagingInfo. Holds an encrypted password, so lists leave it out. */
    staging_info: string | null;
    /** A live site: JSON Previews.PreviewSettings (encrypted secrets inside, so lists and the API leave it out). */
    preview_settings: string | null;
    /** A preview (a staging copy made for a pull request): the request's number. */
    preview_number: number | null;
    created_at: string;
    updated_at: string;
}

export class Site extends Model {
    static table = "sites";
    static fillable: (keyof SiteAttributes)[] = [
        "user_id",
        "team_id",
        "server_id",
        "source_control_id",
        "type",
        "domain",
        "aliases",
        "isolated_user",
        "php_version",
        "port",
        "repository",
        "branch",
        "web_directory",
        "app_directory",
        "backend_directory",
        "build_command",
        "start_command",
        "install_deps",
        "spa_fallback",
        "status",
        "step",
        "error",
        "log",
        "deploy_script",
        "env_content",
        "deploy_status",
        "deploy_log",
        "deployed_at",
        "ssl_mode",
        "ssl_status",
        "ssl_email",
        "ssl_error",
        "ssl_log",
        "ssl_expires_at",
        "origin",
        "auto_deploy",
        "auto_deploy_user_id",
        "auto_deploy_pending",
        "auto_deploy_last_at",
        "webhook_secret",
        "webhook_id",
        "zero_downtime",
        "zd_health_path",
        "zd_drain_seconds",
        "zd_shared_paths",
        "zd_active_slot",
        "zd_active_release",
        "cache_auto_clean",
        "cache_max_mb",
        "cache_max_age_days",
        "cache_size_mb",
        "cache_checked_at",
        "cache_cleaned_at",
        "staging_of",
        "staging_info",
        "preview_settings",
        "preview_number",
    ];

    /**
     * Columns safe and cheap to send in a list: everything except the logs,
     * the deploy script, the environment (secrets) and the webhook secret.
     * Lists of sites use these; one site's page still loads the full row.
     */
    static LIST_COLUMNS: (keyof SiteAttributes)[] = [
        "id", "user_id", "team_id", "server_id", "source_control_id", "type", "domain", "aliases",
        "isolated_user", "php_version", "port", "repository", "branch", "web_directory", "app_directory",
        "backend_directory", "build_command", "start_command", "install_deps", "spa_fallback", "status",
        "step", "error", "deploy_status", "deployed_at", "ssl_mode", "ssl_status", "ssl_email", "ssl_error",
        "ssl_expires_at", "origin", "auto_deploy", "auto_deploy_user_id", "auto_deploy_pending",
        "auto_deploy_last_at", "webhook_id", "zero_downtime", "zd_health_path", "zd_drain_seconds",
        "zd_shared_paths", "zd_active_slot", "zd_active_release", "cache_auto_clean", "cache_max_mb",
        "cache_max_age_days", "cache_size_mb", "cache_checked_at", "cache_cleaned_at", "staging_of", "preview_number", "created_at", "updated_at",
    ];

    /** A team's sites (list columns), newest first. */
    static async forTeam(teamId: number, options: { serverId?: number; limit?: number; offset?: number } = {}) {
        let q = this.query().select(this.LIST_COLUMNS as string[]).where("team_id", teamId);
        if (options.serverId) q = q.where("server_id", options.serverId);
        q = q.orderBy("id", "DESC");
        if (options.limit) q = q.limit(options.limit);
        if (options.offset) q = q.offset(options.offset);
        return (await q.get()) as unknown as SiteAttributes[];
    }

    /** The sites on one server: just the columns the caller names. */
    static async onServer<K extends keyof SiteAttributes>(serverId: number, columns: K[]) {
        return (await this.query().select(columns as string[]).where("server_id", serverId).get()) as unknown as Pick<SiteAttributes, K>[];
    }
}
