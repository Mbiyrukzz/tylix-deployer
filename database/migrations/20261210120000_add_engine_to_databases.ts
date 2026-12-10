import type { Schema } from "@tylix/shared";

// Database users and databases can be MySQL or PostgreSQL. Every row so far is MySQL.

export const up = async (schema: Schema) => {
    await schema.raw("ALTER TABLE db_users ADD COLUMN engine VARCHAR(16) NOT NULL DEFAULT 'mysql'");
    await schema.raw("ALTER TABLE server_databases ADD COLUMN engine VARCHAR(16) NOT NULL DEFAULT 'mysql'");
};

export const down = async (schema: Schema) => {
    await schema.raw("ALTER TABLE server_databases DROP COLUMN engine");
    await schema.raw("ALTER TABLE db_users DROP COLUMN engine");
};
