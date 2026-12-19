import type { Schema, CreateTableBuilder } from "@tylix/shared";

// Alerts (services/Alerts.ts): what each team wants to hear about and where,
// and the alerts themselves, which are also the queue they are sent from.
export const up = async (schema: Schema) => {
    // No row means the defaults: every event, by email.
    await schema.createTable("alert_settings", (table: CreateTableBuilder) => {
        table.increments("id");
        table.integer("team_id").unique();
        table.integer("email");
        table.integer("on_deploy");
        table.integer("on_backup");
        table.integer("on_ssl");
        // Incoming webhook URLs, encrypted: whoever has one can post to the channel.
        table.text("slack_url").nullable();
        table.text("discord_url").nullable();
        table.timestamps();
    });

    await schema.createTable("alerts", (table: CreateTableBuilder) => {
        table.increments("id");
        table.integer("team_id").index();
        // "deploy", "backup" or "ssl".
        table.string("event", 16);
        // What it is about ("backup:12"), to space out repeats.
        table.string("subject", 64).index();
        // One alert per key, however many times or processes notice the problem.
        table.string("dedupe_key", 128).unique();
        table.string("title", 255);
        table.text("message");
        table.string("path", 255);
        // "pending", then "sent", "partial" (some recipients) or "failed" (see error).
        table.string("status", 16).index();
        table.integer("attempts");
        // Epoch ms.
        table.bigInteger("next_attempt_at");
        // JSON: which recipients already have it, so a retry doesn't send it twice.
        table.text("deliveries").nullable();
        table.string("error", 500).nullable();
        table.timestamps();
    });

    // The alerts loop asks for recently failed deployments every few seconds.
    await schema.raw("CREATE INDEX deployments_status_finished_at_index ON deployments (status, finished_at)");
};

export const down = async (schema: Schema) => {
    await schema.raw("DROP INDEX deployments_status_finished_at_index ON deployments");
    await schema.dropTable("alerts");
    await schema.dropTable("alert_settings");
};
