import { Model } from "@tylix/orm";

/**
 * One app instance of a zero-downtime site (the "blue" or "green" slot).
 * The port lives here, not on the site: UNIQUE(server_id, port) means two
 * apps on a server can never be handed the same port, and UNIQUE(site_id, slot)
 * keeps one row per slot. A row is deleted when its instance is stopped,
 * which is what frees the port.
 *
 * status: reserved (port held, nothing started) -> starting -> active -> draining
 */
export interface SiteInstanceAttributes {
    id: number;
    server_id: number;
    site_id: number;
    slot: string;
    port: number;
    release_id: string;
    deployment_id: number;
    status: string;
    created_at: string;
    updated_at: string;
}

export class SiteInstance extends Model {
    static table = "site_instances";
    static fillable: (keyof SiteInstanceAttributes)[] = [
        "server_id",
        "site_id",
        "slot",
        "port",
        "release_id",
        "deployment_id",
        "status",
    ];
}
