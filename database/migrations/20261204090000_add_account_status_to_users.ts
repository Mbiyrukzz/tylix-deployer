import type { Schema } from "@tylix/shared";

// Deactivating and deleting an account (Settings -> Close account).
//
//   users.deactivated_at    when the person deactivated (or asked to delete)
//                           the account (ISO). Every session ends then; the
//                           next sign-in clears it again.
//   users.deletion_due_at   when the account and everything only it owns is
//                           erased for good (ISO). Set only by a deletion
//                           request; the hourly sweep in app/schedule.ts
//                           purges the account once this has passed. Signing
//                           in before then cancels the deletion.
export const up = async (schema: Schema) => {
    await schema.raw("ALTER TABLE users ADD COLUMN deactivated_at VARCHAR(40) NULL");
    await schema.raw("ALTER TABLE users ADD COLUMN deletion_due_at VARCHAR(40) NULL");
};

export const down = async (schema: Schema) => {
    await schema.raw("ALTER TABLE users DROP COLUMN deletion_due_at");
    await schema.raw("ALTER TABLE users DROP COLUMN deactivated_at");
};
