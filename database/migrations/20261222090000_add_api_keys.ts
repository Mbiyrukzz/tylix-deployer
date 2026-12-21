import type { Schema, CreateTableBuilder, AlterTableBuilder } from "@tylix/shared";

// API keys: deploy from GitHub Actions or a script (services/ApiKeys.ts,
// routes/api-v1.ts). Only a hash of each key is stored.
export const up = async (schema: Schema) => {
    await schema.createTable("api_keys", (table: CreateTableBuilder) => {
        table.increments("id");
        table.integer("team_id").index();
        // Who made it. The key works only while this person is an owner or admin of the team.
        table.integer("user_id");
        table.string("name", 80);
        // The start of the key ("flux_ab12cd"), so people can tell keys apart.
        table.string("prefix", 16);
        // SHA-256 of the whole key, in hex.
        table.char("token_hash", 64).unique();
        table.integer("can_deploy").default(1);
        table.integer("can_read_logs").default(0);
        // JSON array of site ids; null for every site of the team.
        table.text("site_ids").nullable();
        // Epoch ms.
        table.bigInteger("last_used_at").nullable();
        table.string("last_used_ip", 64).nullable();
        table.bigInteger("expires_at").nullable();
        table.timestamps();
    });

    // The key that queued a deployment (triggered_by "api").
    await schema.alterTable("deployments", (table: AlterTableBuilder) => {
        table.integer("api_key_id").nullable();
    });
};

export const down = async (schema: Schema) => {
    await schema.alterTable("deployments", (table: AlterTableBuilder) => {
        table.dropColumn("api_key_id");
    });
    await schema.dropTable("api_keys");
};
