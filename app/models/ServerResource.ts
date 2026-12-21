import { Model } from "@tylix/orm";

export interface ServerResourceAttributes {
    id: number;
    server_id: number;
    /** JSON: ResourceRules.ResourceState. */
    state: string;
    created_at: string;
    updated_at: string;
}

/** What the disk, memory and CPU alerts know about a server (ResourceMonitor). */
export class ServerResource extends Model {
    static table = "server_resources";
    static fillable: (keyof ServerResourceAttributes)[] = ["server_id", "state"];
}
