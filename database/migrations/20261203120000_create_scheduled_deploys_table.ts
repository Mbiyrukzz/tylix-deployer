import type { Schema, CreateTableBuilder } from "@tylix/shared";

// Deploys set to run at a given time (ScheduledDeploys). One row per schedule;
// the queue runner turns a due row into a normal deployment.
export const up = async (schema: Schema) => {
    await schema.createTable("scheduled_deploys", (table: CreateTableBuilder) => {
        table.increments("id");
        table.integer("site_id").index();
        table.integer("team_id").index();
        // Who scheduled it; the deployment is recorded as theirs.
        table.integer("user_id");
        // When to deploy, as an ISO time in UTC.
        table.string("run_at", 40).index();
        // The scheduler's time zone (IANA name), to show the time as they chose it.
        table.string("time_zone", 64).nullable();
        // "pending", then "done" (deployment_id set), "cancelled", "missed"
        // (Flux wasn't running near the time) or "skipped" (couldn't deploy; see note).
        table.string("status", 16).index();
        table.integer("deployment_id").nullable();
        table.string("note", 500).nullable();
        table.timestamps();
    });
};

export const down = async (schema: Schema) => {
    await schema.dropTable("scheduled_deploys");
};
