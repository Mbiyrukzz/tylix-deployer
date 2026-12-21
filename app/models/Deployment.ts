import { Model } from "@tylix/orm";

export interface DeploymentAttributes {
    id: number;
    site_id: number;
    user_id: number;
    team_id: number;
    status: string;
    log: string;
    branch: string;
    commit_sha: string;
    commit_message: string;
    started_at: string;
    finished_at: string;
    triggered_by: string | null;
    strategy: string | null;
    stage: string | null;
    release_id: string | null;
    previous_release_id: string | null;
    slot: string | null;
    port: number | null;
    // Queue bookkeeping (SiteDeployer): set when queued, the process running it,
    // its last sign of life, and 1 when someone pressed Cancel.
    queued_at: string | null;
    runner: string | null;
    heartbeat_at: string | null;
    cancel_requested: number;
    /** The API key that queued it (triggered_by "api"). */
    api_key_id: number | null;
    created_at: string;
    updated_at: string;
}

export class Deployment extends Model {
    static table = "deployments";
    static fillable: (keyof DeploymentAttributes)[] = [
        "site_id",
        "user_id",
        "team_id",
        "status",
        "log",
        "branch",
        "commit_sha",
        "commit_message",
        "started_at",
        "finished_at",
        "triggered_by",
        "strategy",
        "stage",
        "release_id",
        "previous_release_id",
        "slot",
        "port",
        "queued_at",
        "runner",
        "heartbeat_at",
        "cancel_requested",
        "api_key_id",
    ];
}