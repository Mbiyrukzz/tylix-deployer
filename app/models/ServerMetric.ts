import { Model } from "@tylix/orm";

export interface ServerMetricAttributes {
    id: number;
    server_id: number;
    /** Epoch ms. */
    at: number;
    /** Tenths of a percent. */
    cpu: number | null;
    mem: number | null;
    disk: number | null;
    disk_used: number | null;
    disk_size: number | null;
    /** Hundredths. */
    load1: number;
}

/** One reading of a server's disk, memory and CPU (ResourceMonitor). Kept for 8 days. */
export class ServerMetric extends Model {
    static table = "server_metrics";
    static timestamps = false;
    static fillable: (keyof ServerMetricAttributes)[] = ["server_id", "at", "cpu", "mem", "disk", "disk_used", "disk_size", "load1"];
}
