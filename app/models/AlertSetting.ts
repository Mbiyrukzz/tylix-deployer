import { Model } from "@tylix/orm";

export interface AlertSettingAttributes {
    id: number;
    team_id: number;
    email: number;
    on_deploy: number;
    on_backup: number;
    on_ssl: number;
    on_server: number;
    on_site: number;
    on_resource: number;
    /** Percentages; 0 turns one off (ResourceRules.THRESHOLD_CHOICES). */
    disk_pct: number;
    mem_pct: number;
    cpu_pct: number;
    /** Encrypted. */
    slack_url: string | null;
    /** Encrypted. */
    discord_url: string | null;
    created_at: string;
    updated_at: string;
}

/** What a team is alerted about, and where. No row means the defaults (Alerts.settingsOf). */
export class AlertSetting extends Model {
    static table = "alert_settings";
    static fillable: (keyof AlertSettingAttributes)[] = [
        "team_id", "email", "on_deploy", "on_backup", "on_ssl", "on_server", "on_site", "on_resource", "disk_pct", "mem_pct", "cpu_pct",
        "slack_url", "discord_url",
    ];
}
