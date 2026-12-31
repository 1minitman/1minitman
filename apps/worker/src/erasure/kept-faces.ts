import type { Database, Tx } from '@1minitman/db';
import type { FieldCipher } from '@1minitman/storage';
import { sql } from 'drizzle-orm';
import { LIVENESS_FACE_REF_COLUMN } from '../verification/aws-face';
import type { LivenessVendorDeletion } from '../verification/liveness-vendor';

// P-1363 (TRX-1138; GAP-MOD06-38): a passed AWS face check keeps its FaceId, sealed, on the
// session until liveness.template moves it into face_templates (P-1362, migration 0364). A member
// erased in that time would lose the session by the erasure's delete and leave the face in the AWS
// collection, which is not acceptable however rare (coordinator, 31 Dec 2026). So erasure deletes
// every FaceId still kept on the member's sessions at AWS first, and the erasing transaction
// refuses while one remains. A FaceId the API indexed but could not record (`orphan_face_id`,
// P-1362) is deleted the same way.

/** The vendor deletion and the field cipher, read when each run starts. */
export interface KeptFaces {
  vendor: LivenessVendorDeletion;
  /** Null when no field key is set: a kept FaceId cannot be opened, so the erasure waits. */
  cipher: FieldCipher | null;
}

/** A FaceId is still kept on one of the member's sessions: the erasure is retried. */
export class KeptFaceRemainsError extends Error {
  override readonly name = 'KeptFaceRemainsError';
  constructor() {
    super('a face is still kept on a face check session; erasure retried');
  }
}

/**
 * Deletes at the vendor every FaceId still kept on the member's sessions, then clears each, before
 * the erasing transaction. Throws (the attempt fails and is retried) when one cannot be deleted: no
 * vendor or field key, a FaceId that will not open, or the vendor refusing. Returns how many went.
 */
export const deleteKeptFaces = async (
  database: Database,
  faces: KeptFaces | undefined,
  member: string,
  signal?: AbortSignal,
): Promise<number> => {
  const orphans = await database.sql<{ id: string; vendor: string; face_id: string }[]>`
    SELECT id::text AS id, vendor, orphan_face_id AS face_id FROM liveness_sessions
     WHERE user_id = ${member}::uuid AND orphan_face_id IS NOT NULL
     ORDER BY created_at, id`;
  if (orphans.length > 0 && !faces) throw new Error('an orphan face needs the liveness vendor');
  for (const session of orphans) {
    await faces!.vendor.deleteTemplate({
      vendor: session.vendor,
      templateRef: new TextEncoder().encode(session.face_id),
      ...(signal ? { signal } : {}),
    });
    await database.sql`
      UPDATE liveness_sessions SET orphan_face_id = NULL
       WHERE id = ${session.id}::uuid AND orphan_face_id = ${session.face_id}`;
  }
  const kept = await database.sql<{ id: string; vendor: string; ref: Uint8Array }[]>`
    SELECT id::text AS id, vendor, vendor_face_ref_enc AS ref FROM liveness_sessions
     WHERE user_id = ${member}::uuid AND vendor_face_ref_enc IS NOT NULL
     ORDER BY created_at, id`;
  if (kept.length === 0) return orphans.length;
  if (!faces?.cipher) throw new Error('a kept face cannot be opened: field encryption is off');
  for (const session of kept) {
    const faceId = await faces.cipher.decrypt(LIVENESS_FACE_REF_COLUMN, session.id, session.ref);
    await faces.vendor.deleteTemplate({
      vendor: session.vendor,
      templateRef: faceId,
      ...(signal ? { signal } : {}),
    });
    await database.sql`
      UPDATE liveness_sessions SET vendor_face_ref_enc = NULL
       WHERE id = ${session.id}::uuid AND vendor_face_ref_enc = ${Buffer.from(session.ref)}`;
  }
  return orphans.length + kept.length;
};

/** Inside the erasing transaction, before the member's sessions go: none may keep a face. */
export const assertNoKeptFaces = async (tx: Pick<Tx, 'execute'>, member: string) => {
  const [left] = await tx.execute(sql`
    SELECT 1 FROM liveness_sessions
     WHERE user_id = ${member}::uuid
       AND (vendor_face_ref_enc IS NOT NULL OR orphan_face_id IS NOT NULL)
       FOR UPDATE`);
  if (left) throw new KeptFaceRemainsError();
};
