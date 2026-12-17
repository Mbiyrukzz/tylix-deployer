import type { Schema } from "@tylix/shared";

// Build cache cleanup (SiteCache): each site's build caches (cargo's target,
// Go's and npm's caches) are trimmed after deploys and once a day.
//
//   sites.cache_auto_clean     1 when Flux cleans by itself (the default)
//   sites.cache_max_mb         past this size the caches are emptied (default 5 GB)
//   sites.cache_max_age_days   files not used for this many days are removed
//   sites.cache_size_mb        the size last measured, or NULL before the first check
//   sites.cache_checked_at     when it was measured (ISO)
//   sites.cache_cleaned_at     when it was last cleaned (ISO)
export const up = async (schema: Schema) => {
    await schema.raw("ALTER TABLE sites ADD COLUMN cache_auto_clean INT NOT NULL DEFAULT 1");
    await schema.raw("ALTER TABLE sites ADD COLUMN cache_max_mb INT NOT NULL DEFAULT 5120");
    await schema.raw("ALTER TABLE sites ADD COLUMN cache_max_age_days INT NOT NULL DEFAULT 14");
    await schema.raw("ALTER TABLE sites ADD COLUMN cache_size_mb INT NULL");
    await schema.raw("ALTER TABLE sites ADD COLUMN cache_checked_at VARCHAR(40) NULL");
    await schema.raw("ALTER TABLE sites ADD COLUMN cache_cleaned_at VARCHAR(40) NULL");
};

export const down = async (schema: Schema) => {
    await schema.raw("ALTER TABLE sites DROP COLUMN cache_cleaned_at");
    await schema.raw("ALTER TABLE sites DROP COLUMN cache_checked_at");
    await schema.raw("ALTER TABLE sites DROP COLUMN cache_size_mb");
    await schema.raw("ALTER TABLE sites DROP COLUMN cache_max_age_days");
    await schema.raw("ALTER TABLE sites DROP COLUMN cache_max_mb");
    await schema.raw("ALTER TABLE sites DROP COLUMN cache_auto_clean");
};
