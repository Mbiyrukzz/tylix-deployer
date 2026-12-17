import { Model } from "@tylix/orm";

export interface DeploymentLogChunkAttributes {
    id: number;
    deployment_id: number;
    site_id: number;
    seq: number;
    body: string;
    created_at: string;
    updated_at: string;
}

/** A piece of a running deployment's log (see DeployLog). */
export class DeploymentLogChunk extends Model {
    static table = "deployment_log_chunks";
    static fillable: (keyof DeploymentLogChunkAttributes)[] = ["deployment_id", "site_id", "seq", "body"];
}
