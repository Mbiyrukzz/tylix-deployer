import type { Schema, CreateTableBuilder } from "@tylix/shared";

// A running deployment's log, as it streams (DeployLog). The runner appends
// only the new output here (a small insert) instead of rewriting the whole
// log on the deployment and site rows every couple of seconds. When the
// deployment ends, the full log is written to those rows once and its chunks
// are deleted, so this table only ever holds the logs of running deploys.
export const up = async (schema: Schema) => {
    await schema.createTable("deployment_log_chunks", (table: CreateTableBuilder) => {
        table.increments("id");
        table.integer("deployment_id");
        table.integer("site_id").index();
        // 1, 2, 3… within the deployment: readers ask for the chunks after the last one they have.
        table.integer("seq");
        table.mediumText("body");
        table.timestamps();
    });
    await schema.raw("CREATE INDEX deployment_log_chunks_deployment_seq_index ON deployment_log_chunks (deployment_id, seq)");
};

export const down = async (schema: Schema) => {
    await schema.dropTable("deployment_log_chunks");
};
