import type { Schema, AlterTableBuilder } from "@tylix/shared";

// The last calls made with each API key (services/ApiKeys.ts, shown on Settings → API keys).
export const up = async (schema: Schema) => {
    await schema.alterTable("api_keys", (table: AlterTableBuilder) => {
        // JSON: [{ at, method, path, status, ip }], newest first, at most 25. Written in batches.
        table.text("recent_calls").nullable();
    });
};

export const down = async (schema: Schema) => {
    await schema.alterTable("api_keys", (table: AlterTableBuilder) => {
        table.dropColumn("recent_calls");
    });
};
