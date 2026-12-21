import type { Schema, CreateTableBuilder, AlterTableBuilder } from "@tylix/shared";

// Whether each website answers (services/SiteMonitor.ts).
export const up = async (schema: Schema) => {
    // On for teams that already saved their settings, like every other event.
    await schema.alterTable("alert_settings", (table: AlterTableBuilder) => {
        table.integer("on_site").default(1);
    });

    // One row per site that was checked at least once.
    await schema.createTable("site_health", (table: CreateTableBuilder) => {
        table.increments("id");
        table.integer("site_id").unique();
        // What was requested. A site with another domain, or that moved to https, starts over.
        table.string("url", 300);
        // 1 once it has answered: only then can it go down.
        table.integer("watched");
        // "up", "failing" (not sure yet), "down", or "unseen" (never answered).
        table.string("state", 16);
        // The latest check. status_code is 0 when there was no answer.
        table.integer("status_code");
        table.integer("response_ms");
        table.string("reason", 16);
        // Epoch ms, 0 for never.
        table.bigInteger("checked_at");
        table.bigInteger("down_since");
        table.bigInteger("failed_at");
        table.integer("failures");
        // 1 once the team was told, so it is also told when the site is back.
        table.integer("alerted");
        table.timestamps();
    });
};

export const down = async (schema: Schema) => {
    await schema.dropTable("site_health");
    await schema.alterTable("alert_settings", (table: AlterTableBuilder) => {
        table.dropColumn("on_site");
    });
};
