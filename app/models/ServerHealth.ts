import { Model } from "@tylix/orm";

export interface ServerHealthAttributes {
    id: number;
    server_id: number;
    address: string;
    down_since: number;
    failed_at: number;
    failures: number;
    alerted: number;
    created_at: string;
    updated_at: string;
}

/** Whether a server answers (ServerMonitor). No row: Flux never logged in to it. */
export class ServerHealth extends Model {
    static table = "server_health";
    static fillable: (keyof ServerHealthAttributes)[] = ["server_id", "address", "down_since", "failed_at", "failures", "alerted"];
}
