import type { Schema, AlterTableBuilder } from "@tylix/shared";

// A backup that runs before each deploy of a site (services/DeployBackup.ts).
export const up = async (schema: Schema) => {
    await schema.alterTable("server_backups", (table: AlterTableBuilder) => {
        // The site whose deploys it runs before; null for scheduled backups.
        table.integer("deploy_site_id").nullable().index();
    });
};

export const down = async (schema: Schema) => {
    await schema.alterTable("server_backups", (table: AlterTableBuilder) => {
        table.dropIndex("server_backups_deploy_site_id_index");
        table.dropColumn("deploy_site_id");
    });
};
