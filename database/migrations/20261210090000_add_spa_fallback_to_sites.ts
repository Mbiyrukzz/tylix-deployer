import type { Schema } from "@tylix/shared";

// Static sites: nginx can send paths with no file to /index.html.
//
//   sites.spa_fallback   1 when it does (Angular and Vue always do, whatever
//                        this says; see usesIndexFallback in SiteTypes)
export const up = async (schema: Schema) => {
    await schema.raw("ALTER TABLE sites ADD COLUMN spa_fallback INT NOT NULL DEFAULT 0");
};

export const down = async (schema: Schema) => {
    await schema.raw("ALTER TABLE sites DROP COLUMN spa_fallback");
};
