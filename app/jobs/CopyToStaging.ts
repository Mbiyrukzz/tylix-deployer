/**
 * Job: CopyToStaging
 *
 * Makes a staging copy of a site, or copies the live data into one again
 * (services/StagingCopy.ts). Dispatched by routes/site-staging.ts, run by
 * `npx tylix queue:work`. StagingCopy.run saves progress, the log and any
 * failure on the copy's row and never throws.
 */

import { StagingCopy } from "../services/StagingCopy.js";

export const CopyToStaging = {
    async handle(payload: { siteId: number | string; kind?: string; databases?: boolean; files?: boolean; [key: string]: unknown }) {
        const kind = payload.kind === "refresh" ? "refresh" : "create";
        await StagingCopy.run(Number(payload.siteId), kind, {
            databases: payload.databases !== false,
            files: payload.files !== false,
        });
    },
};
