import type postgres from 'postgres';

// A synthetic face template for tests outside this package (P-0704). Only the worker and this
// package may name the sealed template column (TRX-199: profile-models.test.ts fails on any API
// code that does), so an API test that needs a template row asks for one here. The sealed
// reference is one dummy byte, never a real vendor reference.

export const insertSyntheticFaceTemplate = async (
  sql: postgres.Sql | postgres.TransactionSql,
  input: { userId: string; deletedAt?: string | null; retainedForBan?: boolean },
): Promise<void> => {
  await sql`
    INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc, deleted_at, retained_for_ban)
    VALUES (${input.userId}::uuid, 'synthetic', ${Buffer.from([0])},
            ${input.deletedAt ?? null}::timestamptz, ${input.retainedForBan ?? false})`;
};
