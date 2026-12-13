import { sql } from 'drizzle-orm';
import type { Tx } from './transactions';

// Test fixtures that write columns API code must never name (TRX-199). API tests seed through these
// and then check the seeded value appears in no response, without naming the column themselves.

/**
 * A `face_templates` row for `userId` holding `sealedRef` as the sealed template reference and
 * `fingerprint` as the de-duplication fingerprint. Call it in an owner or worker transaction.
 */
export const insertFaceTemplateFixture = async (
  tx: Pick<Tx, 'execute'>,
  input: { userId: string; vendor: string; sealedRef: Uint8Array; fingerprint: Uint8Array },
): Promise<void> => {
  await tx.execute(sql`
    INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc, dedupe_fingerprint)
    VALUES (${input.userId}, ${input.vendor}, ${Buffer.from(input.sealedRef)},
            ${Buffer.from(input.fingerprint)})`);
};
