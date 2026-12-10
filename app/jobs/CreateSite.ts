/**
 * Job: CreateSite
 *
 * Sets up a new site on its server: dispatched by POST /api/sites, run by
 * `npx tylix queue:work`. The work is SiteProvisioner.run, the provisioner
 * that knows every site type (isolated user, clone, install, build, the
 * app's systemd unit and the nginx vhost); it saves progress, the log and
 * any failure on the site row and never throws.
 *
 * This job used to carry its own provisioner, which only knew PHP and
 * Node.js sites: every other type got a bare vhost and no service until
 * HTTPS rewrote the config.
 */

import { Site } from "../models/Site.js";
import { SiteProvisioner } from "../services/SiteProvisioner.js";

export const CreateSite = {
    async handle(payload: { siteId: number | string; [key: string]: unknown }) {
        const id = Number(payload.siteId);
        const site = (await Site.find(id)) as { status?: string } | null;
        // Gone, or already set up (a job run twice).
        if (!site || site.status === "ready") return;
        await SiteProvisioner.run(id);
    },
};
