import type { Schema } from "@tylix/shared";

// Auto deploy: a push to the site's branch queues a deployment (AutoDeploy).
//
//   sites.auto_deploy           1 when the person turned it on
//   sites.auto_deploy_user_id   who turned it on; push deploys are recorded as theirs
//   sites.auto_deploy_pending   1 when a push came in while a deploy was running:
//                               the runner queues one more when it finishes
//   sites.auto_deploy_last_at   when the last valid push arrived (ISO)
//   sites.webhook_secret        encrypted; GitHub signs with it, GitLab sends it back
//   sites.webhook_id            the hook's id on GitHub / GitLab ("" when added by hand)
//   deployments.triggered_by    "" for the Deploy button, "push" for auto deploys
export const up = async (schema: Schema) => {
    await schema.raw("ALTER TABLE sites ADD COLUMN auto_deploy INT NOT NULL DEFAULT 0");
    await schema.raw("ALTER TABLE sites ADD COLUMN auto_deploy_user_id INT NULL");
    await schema.raw("ALTER TABLE sites ADD COLUMN auto_deploy_pending INT NOT NULL DEFAULT 0");
    await schema.raw("ALTER TABLE sites ADD COLUMN auto_deploy_last_at VARCHAR(40) NULL");
    await schema.raw("ALTER TABLE sites ADD COLUMN webhook_secret TEXT NULL");
    await schema.raw("ALTER TABLE sites ADD COLUMN webhook_id VARCHAR(64) NULL");
    await schema.raw("ALTER TABLE deployments ADD COLUMN triggered_by VARCHAR(16) NULL");
};

export const down = async (schema: Schema) => {
    await schema.raw("ALTER TABLE deployments DROP COLUMN triggered_by");
    await schema.raw("ALTER TABLE sites DROP COLUMN webhook_id");
    await schema.raw("ALTER TABLE sites DROP COLUMN webhook_secret");
    await schema.raw("ALTER TABLE sites DROP COLUMN auto_deploy_last_at");
    await schema.raw("ALTER TABLE sites DROP COLUMN auto_deploy_pending");
    await schema.raw("ALTER TABLE sites DROP COLUMN auto_deploy_user_id");
    await schema.raw("ALTER TABLE sites DROP COLUMN auto_deploy");
};
