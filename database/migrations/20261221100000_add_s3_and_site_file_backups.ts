import type { Schema, AlterTableBuilder } from "@tylix/shared";

// Backups to S3-compatible storage, and of site files (services/BackupScript.ts).
export const up = async (schema: Schema) => {
    // An S3 connection keeps its access key in app_key and its secret, encrypted,
    // in app_secret, like Dropbox. Where it writes (endpoint, region, bucket,
    // folder) is this JSON (services/S3.ts, S3Target). Null for Dropbox.
    await schema.alterTable("backup_storages", (table: AlterTableBuilder) => {
        table.text("settings").nullable();
    });
    // JSON list of the site ids whose files a backup covers. Null: none.
    await schema.alterTable("server_backups", (table: AlterTableBuilder) => {
        table.text("site_ids").nullable();
    });
};

export const down = async (schema: Schema) => {
    await schema.alterTable("server_backups", (table: AlterTableBuilder) => {
        table.dropColumn("site_ids");
    });
    await schema.alterTable("backup_storages", (table: AlterTableBuilder) => {
        table.dropColumn("settings");
    });
};
