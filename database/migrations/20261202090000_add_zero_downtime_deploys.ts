import type { Schema, CreateTableBuilder } from "@tylix/shared";

// Zero-downtime deploys (see app/services/ZeroDowntime.ts).
//
//   sites.zero_downtime        1 when someone turned it on for the site (off by default, every site opts in)
//   sites.zd_health_path       path checked on the new instance before it gets traffic
//   sites.zd_drain_seconds     how long the previous instance keeps finishing requests after the switch
//   sites.zd_shared_paths      JSON list of paths shared by every release (uploads, storage...); NULL = type defaults
//   sites.zd_active_slot       "blue" / "green" serving traffic, NULL while the classic app service still does
//   sites.zd_active_release    release folder name that /home/<user>/<domain> points at
//
//   deployments.strategy       "in_place" or "zero_downtime"
//   deployments.stage          where a zero-downtime deploy is (preparing, building, starting, switching, ...)
//   deployments.release_id     the release this deployment built (or, for a rollback, switched back to)
//   deployments.previous_release_id
//   deployments.slot / port    the instance that went live
//
//   site_instances             one row per running (or starting) app instance. The port belongs to the
//                              instance, not the site: UNIQUE(server_id, port) is what stops two apps
//                              on a server from ever being handed the same port.
export const up = async (schema: Schema) => {
    await schema.raw("ALTER TABLE sites ADD COLUMN zero_downtime INT NOT NULL DEFAULT 0");
    await schema.raw("ALTER TABLE sites ADD COLUMN zd_health_path VARCHAR(255) NOT NULL DEFAULT '/'");
    await schema.raw("ALTER TABLE sites ADD COLUMN zd_drain_seconds INT NOT NULL DEFAULT 30");
    await schema.raw("ALTER TABLE sites ADD COLUMN zd_shared_paths TEXT NULL");
    await schema.raw("ALTER TABLE sites ADD COLUMN zd_active_slot VARCHAR(10) NULL");
    await schema.raw("ALTER TABLE sites ADD COLUMN zd_active_release VARCHAR(64) NULL");

    await schema.raw("ALTER TABLE deployments ADD COLUMN strategy VARCHAR(20) NULL");
    await schema.raw("ALTER TABLE deployments ADD COLUMN stage VARCHAR(30) NULL");
    await schema.raw("ALTER TABLE deployments ADD COLUMN release_id VARCHAR(64) NULL");
    await schema.raw("ALTER TABLE deployments ADD COLUMN previous_release_id VARCHAR(64) NULL");
    await schema.raw("ALTER TABLE deployments ADD COLUMN slot VARCHAR(10) NULL");
    await schema.raw("ALTER TABLE deployments ADD COLUMN port INT NULL");

    await schema.createTable("site_instances", (table: CreateTableBuilder) => {
        table.increments("id");

        table.integer("server_id");
        table.integer("site_id");
        table.string("slot");
        table.integer("port");
        table.string("release_id");
        table.integer("deployment_id");
        table.string("status");

        table.timestamps();
    });
    await schema.raw("CREATE UNIQUE INDEX site_instances_server_port ON site_instances (server_id, port)");
    await schema.raw("CREATE UNIQUE INDEX site_instances_site_slot ON site_instances (site_id, slot)");
};

export const down = async (schema: Schema) => {
    await schema.dropTable("site_instances");

    await schema.raw("ALTER TABLE deployments DROP COLUMN port");
    await schema.raw("ALTER TABLE deployments DROP COLUMN slot");
    await schema.raw("ALTER TABLE deployments DROP COLUMN previous_release_id");
    await schema.raw("ALTER TABLE deployments DROP COLUMN release_id");
    await schema.raw("ALTER TABLE deployments DROP COLUMN stage");
    await schema.raw("ALTER TABLE deployments DROP COLUMN strategy");

    await schema.raw("ALTER TABLE sites DROP COLUMN zd_active_release");
    await schema.raw("ALTER TABLE sites DROP COLUMN zd_active_slot");
    await schema.raw("ALTER TABLE sites DROP COLUMN zd_shared_paths");
    await schema.raw("ALTER TABLE sites DROP COLUMN zd_drain_seconds");
    await schema.raw("ALTER TABLE sites DROP COLUMN zd_health_path");
    await schema.raw("ALTER TABLE sites DROP COLUMN zero_downtime");
};
