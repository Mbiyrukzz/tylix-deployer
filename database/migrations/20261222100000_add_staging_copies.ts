import type { Schema, AlterTableBuilder } from "@tylix/shared";

// Staging copies (services/StagingCopy.ts): a site made from another one,
// with copies of its databases and files.
export const up = async (schema: Schema) => {
    await schema.alterTable("sites", (table: AlterTableBuilder) => {
        // The live site this is a copy of; null for every other site.
        table.integer("staging_of").nullable().index();
        // JSON: StagingCopy.StagingInfo (the database copies, the password, the last copy's progress).
        table.text("staging_info").nullable();
    });
};

export const down = async (schema: Schema) => {
    await schema.alterTable("sites", (table: AlterTableBuilder) => {
        table.dropIndex("sites_staging_of_index");
        table.dropColumn("staging_of", "staging_info");
    });
};
