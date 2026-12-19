import type { Schema, AlterTableBuilder } from "@tylix/shared";

// What the server settings page shows about the connection and the deploy key.
// The code wrote these from the start, but the columns were never created and
// the ORM dropped the values without a word.
//
//   last_checked_at  when Flux last tried to log in (ISO)
//   last_error       why that failed, "" when it worked
//   key_rotated_at   when the deploy key was last replaced (ISO)
const COLUMNS: [string, number][] = [["last_checked_at", 32], ["last_error", 300], ["key_rotated_at", 32]];

export const up = async (schema: Schema) => {
    for (const [name, length] of COLUMNS) {
        try {
            await schema.alterTable("servers", (table: AlterTableBuilder) => {
                table.string(name, length).nullable();
            });
        } catch (error) {
            // Column already exists (for example added by hand): skip it.
            const message = error instanceof Error ? error.message : String(error);
            if (!/duplicate column/i.test(message)) throw error;
        }
    }
};

export const down = async (schema: Schema) => {
    await schema.alterTable("servers", (table: AlterTableBuilder) => {
        for (const [name] of COLUMNS) table.dropColumn(name);
    });
};
