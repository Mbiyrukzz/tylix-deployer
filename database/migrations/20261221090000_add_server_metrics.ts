import type { Schema, CreateTableBuilder, AlterTableBuilder } from "@tylix/shared";

// Disk, memory and CPU: a reading of each server about every 5 minutes, kept
// for 8 days, and alerts when one runs high (services/ResourceMonitor.ts).
export const up = async (schema: Schema) => {
    // On for teams that already saved their settings, like every other event.
    // The thresholds are percentages; 0 turns one off.
    await schema.alterTable("alert_settings", (table: AlterTableBuilder) => {
        table.integer("on_resource").default(1);
        table.integer("disk_pct").default(90);
        table.integer("mem_pct").default(90);
        table.integer("cpu_pct").default(90);
    });

    await schema.createTable("server_metrics", (table: CreateTableBuilder) => {
        table.increments("id");
        table.integer("server_id");
        // Epoch ms.
        table.bigInteger("at");
        // Tenths of a percent. cpu is null for the first reading after a start
        // or a reboot: it is the average since the reading before.
        table.smallInteger("cpu").nullable();
        table.smallInteger("mem").nullable();
        // The fullest disk, by space or inodes, and its bytes for the forecast.
        table.smallInteger("disk").nullable();
        table.bigInteger("disk_used").nullable();
        table.bigInteger("disk_size").nullable();
        // Hundredths.
        table.integer("load1");
        table.index(["server_id", "at"], "server_metrics_server_id_at_index");
    });

    // What the alerts know about each server's resources: the previous CPU
    // counters and each problem while it lasts (JSON, ResourceRules.ResourceState).
    await schema.createTable("server_resources", (table: CreateTableBuilder) => {
        table.increments("id");
        table.integer("server_id").unique();
        table.text("state");
        table.timestamps();
    });
};

export const down = async (schema: Schema) => {
    await schema.dropTable("server_resources");
    await schema.dropTable("server_metrics");
    await schema.alterTable("alert_settings", (table: AlterTableBuilder) => {
        table.dropColumn("on_resource", "disk_pct", "mem_pct", "cpu_pct");
    });
};
