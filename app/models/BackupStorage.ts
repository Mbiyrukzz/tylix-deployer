import { Model } from "@tylix/orm";

export interface BackupStorageAttributes {
    id: number;
    user_id: number;
    team_id: number;
    name: string;
    /** "dropbox" or "s3". */
    provider: string;
    /** Dropbox: the app key. S3: the access key ID. */
    app_key: string;
    /** Encrypted. Dropbox: the app secret. S3: the secret access key. */
    app_secret: string;
    /** Encrypted. Dropbox only. */
    refresh_token: string;
    /** S3 only: JSON S3Target (endpoint, region, bucket, folder). */
    settings: string | null;
    created_at: string;
    updated_at: string;
}

export class BackupStorage extends Model {
static table = "backup_storages";
static fillable: (keyof BackupStorageAttributes)[] = [
"user_id",
"team_id",
"name",
"provider",
"app_key",
"app_secret",
"refresh_token",
"settings",
];
}
