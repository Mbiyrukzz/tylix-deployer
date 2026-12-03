import { Model } from "@tylix/orm";

export interface ScheduledDeployAttributes {
    id: number;
    site_id: number;
    team_id: number;
    user_id: number;
    run_at: string;
    time_zone: string | null;
    status: string;
    deployment_id: number | null;
    note: string | null;
    created_at: string;
    updated_at: string;
}

export class ScheduledDeploy extends Model {
    static table = "scheduled_deploys";
    static fillable: (keyof ScheduledDeployAttributes)[] = [
        "site_id",
        "team_id",
        "user_id",
        "run_at",
        "time_zone",
        "status",
        "deployment_id",
        "note",
    ];
}
