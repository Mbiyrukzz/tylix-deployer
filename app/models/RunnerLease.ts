import { Model } from "@tylix/orm";

export interface RunnerLeaseAttributes {
    id: number;
    name: string;
    holder: string;
    term: number;
    expires_at: number;
    created_at: string;
    updated_at: string;
}

/** Who runs a run-once background loop (see Lease). */
export class RunnerLease extends Model {
    static table = "runner_leases";
    static fillable: (keyof RunnerLeaseAttributes)[] = ["name", "holder", "term", "expires_at"];
}
