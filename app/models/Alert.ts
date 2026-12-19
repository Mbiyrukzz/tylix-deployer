import { Model } from "@tylix/orm";

export interface AlertAttributes {
    id: number;
    team_id: number;
    event: string;
    subject: string;
    dedupe_key: string;
    title: string;
    message: string;
    path: string;
    status: string;
    attempts: number;
    next_attempt_at: number;
    deliveries: string | null;
    error: string | null;
    created_at: string;
    updated_at: string;
}

/** One alert: something a team was told about, or is about to be (Alerts). */
export class Alert extends Model {
    static table = "alerts";
    static fillable: (keyof AlertAttributes)[] = [
        "team_id", "event", "subject", "dedupe_key", "title", "message", "path", "status", "attempts",
        "next_attempt_at", "deliveries", "error",
    ];
}
