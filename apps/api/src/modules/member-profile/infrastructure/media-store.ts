import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { MediaAssetRow, MediaStore, MediaTx, NewUpload } from '../application/ports';
import { readConfigValue, readMediaSlots } from './profile-store';
import { recomputeProfileStrength } from './strength';
import type { VariantSigner } from './variant-signer';

// PostgreSQL side of the member's media (MOD-04-API-04). `media_assets`, `profile_media` and
// `moderation_cases` have no row-level policy: every query names the member's id itself. Each
// transaction first takes the member's media lock, so caps and slot positions are never raced.

const ASSET_COLUMNS = sql`
  id::text AS id, kind::text AS kind, status::text AS status, face_match::text AS face_match,
  moderation_status::text AS moderation_status, mime_type, bytes,
  encode(sha256, 'hex') AS sha256, storage_key, deleted_at`;

const assetOf = (row: Record<string, unknown>): MediaAssetRow => ({
  ...(row as unknown as MediaAssetRow),
  bytes: Number(row.bytes),
  sha256: (row.sha256 as string | null) ?? null,
  deleted_at: row.deleted_at === null ? null : new Date(row.deleted_at as string),
});

const first = (rows: Record<string, unknown>[]): MediaAssetRow | null =>
  rows[0] ? assetOf(rows[0]) : null;

/** One member's media rows in an open member transaction. */
export const mediaTx = (tx: Tx, memberId: string, signer?: VariantSigner): MediaTx => {
  const member = sql`${memberId}::uuid`;
  return {
    config: (key) => readConfigValue(tx, key),

    async biometricConsentGranted() {
      const [row] = await tx.execute<{ action: string }>(sql`
        SELECT action::text AS action FROM consent_records
         WHERE user_id = ${member} AND kind = 'biometric'
         ORDER BY created_at DESC, id DESC LIMIT 1`);
      return row?.action === 'granted';
    },

    async pendingUpload(kind, sha256) {
      return first(
        await tx.execute<Record<string, unknown>>(sql`
          SELECT ${ASSET_COLUMNS} FROM media_assets
           WHERE user_id = ${member} AND kind = ${kind}::media_kind_t
             AND sha256 = decode(${sha256}, 'hex') AND status = 'quarantine' AND deleted_at IS NULL
           ORDER BY created_at DESC LIMIT 1`),
      );
    },

    async redeclare(mediaId, mimeType, bytes) {
      const row = first(
        await tx.execute<Record<string, unknown>>(sql`
          UPDATE media_assets SET mime_type = ${mimeType}, bytes = ${bytes}
           WHERE id = ${mediaId}::uuid AND user_id = ${member}
           RETURNING ${ASSET_COLUMNS}`),
      );
      if (!row) throw new Error('the pending upload vanished inside its transaction');
      return row;
    },

    async capUsed(kind) {
      const [row] = await tx.execute<{ used: number }>(sql`
        SELECT (SELECT count(*) FROM profile_media
                 WHERE user_id = ${member} AND kind = ${kind}::media_kind_t)
             + (SELECT count(*) FROM media_assets a
                 WHERE a.user_id = ${member} AND a.kind = ${kind}::media_kind_t
                   AND a.deleted_at IS NULL AND a.status IN ('quarantine', 'processing')
                   AND NOT EXISTS (SELECT 1 FROM profile_media pm WHERE pm.media_id = a.id))
               AS used`);
      return Number(row?.used ?? 0);
    },

    async insertUpload(upload: NewUpload) {
      const row = first(
        await tx.execute<Record<string, unknown>>(sql`
          WITH next AS (SELECT uuid_v7() AS id)
          INSERT INTO media_assets (id, user_id, kind, storage_key, mime_type, bytes, sha256)
          SELECT next.id, ${member}, ${upload.kind}::media_kind_t,
                 'u/' || ${memberId} || '/' || next.id::text, ${upload.mimeType}, ${upload.bytes},
                 decode(${upload.sha256}, 'hex')
            FROM next
          RETURNING ${ASSET_COLUMNS}`),
      );
      if (!row) throw new Error('media_assets insert returned no row');
      return row;
    },

    async asset(mediaId) {
      return first(
        await tx.execute<Record<string, unknown>>(sql`
          SELECT ${ASSET_COLUMNS} FROM media_assets
           WHERE id = ${mediaId}::uuid AND user_id = ${member}`),
      );
    },

    async markProcessing(mediaId) {
      await tx.execute(sql`
        UPDATE media_assets SET status = 'processing'
         WHERE id = ${mediaId}::uuid AND user_id = ${member} AND status = 'quarantine'`);
    },

    slots: () => readMediaSlots(tx, memberId, signer),

    async appendSlot(mediaId, kind) {
      await tx.execute(sql`
        INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
        SELECT ${member}, ${mediaId}::uuid, ${kind}::media_kind_t, coalesce(max(position), 0) + 1,
               false
          FROM profile_media WHERE user_id = ${member} AND kind = ${kind}::media_kind_t`);
    },

    async removeSlot(mediaId) {
      await tx.execute(sql`
        DELETE FROM profile_media WHERE user_id = ${member} AND media_id = ${mediaId}::uuid`);
    },

    async rewriteSlots(kind, ids, mainId) {
      // `uq_profile_media_slot` is a unique index, which cannot be deferred, and the position
      // CHECK (1–20) leaves no spare range to move through: the kind's rows are taken out and put
      // back in their new positions, keeping what each row carried.
      const taken = await tx.execute<Record<string, unknown>>(sql`
        DELETE FROM profile_media WHERE user_id = ${member} AND kind = ${kind}::media_kind_t
        RETURNING media_id::text AS media_id, hidden_reason, hidden_until, created_at`);
      const byId = new Map(taken.map((row) => [row.media_id as string, row]));
      if (byId.size !== ids.length || !ids.every((id) => byId.has(id))) {
        throw new Error('rewriteSlots needs every slot of the kind exactly once');
      }
      for (const [index, id] of ids.entries()) {
        const row = byId.get(id)!;
        await tx.execute(sql`
          INSERT INTO profile_media
            (user_id, media_id, kind, position, is_main, hidden_reason, hidden_until, created_at)
          VALUES (${member}, ${id}::uuid, ${kind}::media_kind_t, ${index + 1}, ${id === mainId},
                  ${row.hidden_reason as string | null},
                  ${row.hidden_until === null ? null : new Date(row.hidden_until as string).toISOString()}::timestamptz,
                  ${new Date(row.created_at as string).toISOString()}::timestamptz)`);
      }
    },

    async softDelete(mediaId, at, purgeAfter) {
      await tx.execute(sql`
        UPDATE media_assets
           SET deleted_at = ${at.toISOString()}::timestamptz,
               purge_after = ${purgeAfter.toISOString()}::timestamptz
         WHERE id = ${mediaId}::uuid AND user_id = ${member} AND deleted_at IS NULL`);
    },

    async restore(mediaId) {
      await tx.execute(sql`
        UPDATE media_assets SET deleted_at = NULL, purge_after = NULL
         WHERE id = ${mediaId}::uuid AND user_id = ${member}`);
    },

    async reviewCase(mediaId) {
      const [row] = await tx.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM moderation_cases
         WHERE kind = 'face_mismatch_review' AND source_table = 'media_assets'
           AND source_id = ${mediaId}::uuid`);
      return row?.id ?? null;
    },

    async openReviewCase(mediaId, slaDueAt) {
      // The member's country scopes the case in A13 (`?country=`), as `users.country` holds it.
      const [opened] = await tx.execute<{ id: string }>(sql`
        INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country,
                                      priority, status, sla_due_at)
        VALUES ('face_mismatch_review', ${member}, 'media_assets', ${mediaId}::uuid,
                (SELECT country FROM users WHERE id = ${member}), 3, 'queued',
                ${slaDueAt.toISOString()}::timestamptz)
        ON CONFLICT (kind, source_table, source_id) DO NOTHING
        RETURNING id::text AS id`);
      if (!opened) return null;
      await tx.execute(sql`
        UPDATE media_assets SET face_match = 'manual_review'
         WHERE id = ${mediaId}::uuid AND user_id = ${member}`);
      return opened.id;
    },

    async recomputeStrength(plan) {
      await recomputeProfileStrength(tx, memberId, plan);
    },
  };
};

export const postgresMediaStore = (
  database: Database,
  deps: { signer?: VariantSigner } = {},
): MediaStore => ({
  inTransaction: (memberId, run) =>
    withMemberTx(database, memberId, async (tx) => {
      // The member's media lock, held to the end of the transaction.
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`media:${memberId}`}, 0))`,
      );
      return run(mediaTx(tx, memberId, deps.signer));
    }),
});
