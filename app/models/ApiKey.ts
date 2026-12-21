import { Model } from "@tylix/orm";

export interface ApiKeyAttributes {
    id: number;
    team_id: number;
    /** Who made it: the key works only while they are an owner or admin of the team. */
    user_id: number;
    name: string;
    /** The start of the key, shown in lists ("flux_ab12cd"). */
    prefix: string;
    /** SHA-256 of the key, hex. The key itself is never stored. */
    token_hash: string;
    can_deploy: number;
    can_read_logs: number;
    /** JSON array of site ids, or null for every site of the team. */
    site_ids: string | null;
    /** Epoch ms. */
    last_used_at: number | null;
    last_used_ip: string | null;
    /** JSON: the last calls, newest first ({ at, method, path, status, ip }). Written in batches. */
    recent_calls: string | null;
    /** Epoch ms, or null for a key that doesn't expire. */
    expires_at: number | null;
    created_at: string;
    updated_at: string;
}

/** A team's API key (services/ApiKeys.ts). */
export class ApiKey extends Model {
    static table = "api_keys";
    static fillable: (keyof ApiKeyAttributes)[] = [
        "team_id",
        "user_id",
        "name",
        "prefix",
        "token_hash",
        "can_deploy",
        "can_read_logs",
        "site_ids",
        "last_used_at",
        "last_used_ip",
        "recent_calls",
        "expires_at",
    ];
}
