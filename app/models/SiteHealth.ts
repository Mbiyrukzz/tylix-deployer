import { Model } from "@tylix/orm";

export interface SiteHealthAttributes {
    id: number;
    site_id: number;
    url: string;
    watched: number;
    state: string;
    status_code: number;
    response_ms: number;
    reason: string;
    checked_at: number;
    down_since: number;
    failed_at: number;
    failures: number;
    alerted: number;
    created_at: string;
    updated_at: string;
}

/** Whether a website answers (SiteMonitor). No row: it wasn't checked yet. */
export class SiteHealth extends Model {
    static table = "site_health";
    static fillable: (keyof SiteHealthAttributes)[] = [
        "site_id", "url", "watched", "state", "status_code", "response_ms", "reason", "checked_at",
        "down_since", "failed_at", "failures", "alerted",
    ];
}
