import type { Schema, CreateTableBuilder } from "@tylix/shared";

// Which process runs a background loop that must run once (Lease). The deploy
// runner used to start in every process that loaded it (each web worker of
// `tylix start --workers N`, the queue worker...). Now the processes take
// turns holding a lease and only the holder starts deployments.
//
//   name        the loop ("deploy-runner")
//   holder      the process holding it (pid + random), "" when free
//   term        bumped on every take and renewal: a conditional UPDATE on it
//               means only one process can win, and a holder that was
//               replaced notices at its next renewal
//   expires_at  when the lease lapses unless renewed (epoch ms)
export const up = async (schema: Schema) => {
    await schema.createTable("runner_leases", (table: CreateTableBuilder) => {
        table.increments("id");
        table.string("name", 64).unique();
        table.string("holder", 64);
        table.bigInteger("term");
        table.bigInteger("expires_at");
        table.timestamps();
    });
};

export const down = async (schema: Schema) => {
    await schema.dropTable("runner_leases");
};
