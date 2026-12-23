import { Model } from "@tylix/orm";

export interface ServerBackupAttributes {
    id: number;
    user_id: number;
    team_id: number;
    server_id: number;
    name: string;
   db_names: string;
    /** JSON list of the sites whose files it covers. */
    site_ids: string | null;
    storage_id: number;
    /** "" for the backup a site makes before its deploys. */
    schedule: string;
    /** Set on a site's backup before deploys (services/DeployBackup.ts); null for scheduled ones. */
    deploy_site_id: number | null;
    retention: number;
    created_at: string;
    updated_at: string;
}

export class ServerBackup extends Model {
static table = "server_backups";
static fillable: (keyof ServerBackupAttributes)[] = [
"user_id",
"team_id",
"server_id",
"name",
"db_names",
"site_ids",
"storage_id",
"schedule",
"deploy_site_id",
"retention",
];
}
