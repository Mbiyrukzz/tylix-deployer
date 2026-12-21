import type { Schema, AlterTableBuilder } from "@tylix/shared";

// Preview deployments (services/Previews.ts): a staging copy per pull request.
export const up = async (schema: Schema) => {
    await schema.alterTable("sites", (table: AlterTableBuilder) => {
        // A live site: JSON Previews.PreviewSettings (on/off, base domain, the webhook's
        // encrypted secret, the shared password). Null while previews were never set up.
        table.text("preview_settings").nullable();
        // A preview: the pull / merge request number it was made for; null for every other site.
        table.integer("preview_number").nullable().index();
    });
};

export const down = async (schema: Schema) => {
    await schema.alterTable("sites", (table: AlterTableBuilder) => {
        table.dropIndex("sites_preview_number_index");
        table.dropColumn("preview_settings", "preview_number");
    });
};
