import type { Schema, CreateTableBuilder, AlterTableBuilder } from "@tylix/shared";

// Alerts for servers that can't be reached (services/ServerMonitor.ts).
export const up = async (schema: Schema) => {
    // On for teams that already saved their settings, like every other event.
    await schema.alterTable("alert_settings", (table: AlterTableBuilder) => {
        table.integer("on_server").default(1);
    });

    // One row per server Flux has logged in to at least once, written only when
    // something changes. Kept here so that a restart doesn't forget an outage.
    await schema.createTable("server_health", (table: CreateTableBuilder) => {
        table.increments("id");
        table.integer("server_id").unique();
        // user@host:port. A server that moved starts over.
        table.string("address", 255);
        // Epoch ms of the first and latest failed check of an outage, 0 when it answers.
        table.bigInteger("down_since");
        table.bigInteger("failed_at");
        table.integer("failures");
        // 1 once the team was told, so it is also told when the server is back.
        table.integer("alerted");
        table.timestamps();
    });
};

export const down = async (schema: Schema) => {
    await schema.dropTable("server_health");
    await schema.alterTable("alert_settings", (table: AlterTableBuilder) => {
        table.dropColumn("on_server");
    });
};
