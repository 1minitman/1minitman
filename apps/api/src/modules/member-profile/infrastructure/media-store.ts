import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import type { MediaAssetRow, MediaStore, MediaTx, NewUpload } from '../application/ports';
import { readConfigValue, readMediaSlots, recordUpgradeSteps } from './profile-store';
import { recomputeProfileStrength } from './strength';
import type { VariantSigner } from './variant-signer';

// PostgreSQL side of the member's media (MOD-04-API-04). Every query names the member's id itself,
// and the row policies of migration 0077 hold the profile tables to the member's own rows.
// `profile_media` is written only through the definer functions of migration 0086, which keep each
// slot's hide. Each transaction first takes the member's media lock, so caps and slot positions
// are never raced.

const ASSET_COLUMNS = sql`
  id::text AS id, kind::text AS kind, status::text AS status, face_match::text AS face_match,
  moderation_status::text AS moderation_status, mime_type, bytes,
  encode(sha256, 'hex') AS sha256, storage_key, deleted_at, upgrade_plan::text AS upgrade_plan`;

const assetOf = (row: Record<string, unknown>): MediaAssetRow => ({
  ...(row as unknown as MediaAssetRow),
  bytes: Number(row.bytes),
  sha256: (row.sha256 as string | null) ?? null,
  deleted_at: row.deleted_at === null ? null : new Date(row.deleted_at as string),
});

const first = (rows: Record<string, unknown>[]): MediaAssetRow | null =>
  rows[0] ? assetOf(rows[0]) : null;

/**
 * A slot write refused by its definer function (migration 0086): the main-photo and readiness
 * refusals answer as the application already does; any other refusal is a bug in the caller and
 * stays a server error.
 */
const slotWrite = async (write: Promise<unknown>): Promise<void> => {
  try {
    await write;
  } catch (error) {
    const code =
      (error as { code?: string }).code ?? (error as { cause?: { code?: string } }).cause?.code;
    if (code === 'MP004' || code === 'MP006' || code === 'MP021') {
      throw new ProblemError('main_photo_required', {
        detail: 'the main photo stays first; make another photo main instead',
      });
    }
    if (code === 'MP005') {
      throw new ProblemError('media_not_ready', {
        detail: 'only a shown, active photo can be the main photo',
      });
    }
    // MP015 (migration 0096): the photo's plan hide ran past its deletion date (BL6).
    if (code === 'MP012' || code === 'MP015') {
      throw new ProblemError('media_not_ready', { detail: 'this media cannot take a slot' });
    }
    throw error;
  }
};

/** One member's media rows in an open member transaction. */
export const mediaTx = (tx: Tx, memberId: string, signer?: VariantSigner): MediaTx => {
  const member = sql`${memberId}::uuid`;
  return {
    config: (key) => readConfigValue(tx, key),
    completeUpgradeSteps: (steps) => recordUpgradeSteps(tx, memberId, steps),

    async roleLimit(role, key) {
      const [row] = await tx.execute<{ value: unknown }>(sql`
        SELECT value FROM role_entitlements
         WHERE role = ${role}::member_role_t AND entitlement_key = ${key}`);
      if (!row) return undefined;
      return typeof row.value === 'number' ? row.value : null;
    },

    async hidePendingUpgrade(mediaId) {
      await slotWrite(tx.execute(sql`SELECT hide_pending_upgrade(${member}, ${mediaId}::uuid)`));
    },

    async biometricConsentWithdrawn() {
      const [row] = await tx.execute<{ action: string }>(sql`
        SELECT action::text AS action FROM consent_records
         WHERE user_id = ${member} AND kind = 'biometric'
         ORDER BY created_at DESC, id DESC LIMIT 1`);
      return row?.action === 'withdrawn';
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
          INSERT INTO media_assets (id, user_id, kind, storage_key, mime_type, bytes, sha256,
                                    upgrade_plan)
          SELECT next.id, ${member}, ${upload.kind}::media_kind_t,
                 -- P-1055 (TRX-831): evidence under its own prefix (0311's insert policy).
                 CASE WHEN ${upload.kind}::media_kind_t = 'evidence' THEN 'e/' ELSE 'u/' END
                   || ${memberId} || '/' || next.id::text, ${upload.mimeType}, ${upload.bytes},
                 decode(${upload.sha256}, 'hex'), ${upload.upgradePlan}::plan_t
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

    async appendSlot(mediaId) {
      // The slot's kind and hide come from the asset (migration 0086, TRX-259).
      await slotWrite(tx.execute(sql`SELECT append_profile_media(${member}, ${mediaId}::uuid)`));
    },

    async removeSlot(mediaId) {
      await slotWrite(tx.execute(sql`SELECT remove_profile_media(${member}, ${mediaId}::uuid)`));
    },

    async rewriteSlots(kind, ids, mainId) {
      // The kind's rows are taken out and put back in their new positions inside the database,
      // each keeping its stored hide (migration 0086, TRX-259): the member role cannot insert or
      // delete a slot itself.
      const order = sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      );
      await slotWrite(
        tx.execute(sql`
          SELECT reorder_profile_media(${member}, ${kind}::media_kind_t, ARRAY[${order}]::uuid[],
                                       ${mainId}::uuid)`),
      );
    },

    async softDelete(mediaId, at, purgeAfter) {
      // P-1054 (TRX-830, M2): a purge already scheduled sooner (a rejection, a hide) keeps its date.
      await tx.execute(sql`
        UPDATE media_assets
           SET deleted_at = ${at.toISOString()}::timestamptz,
               purge_after = LEAST(purge_after, ${purgeAfter.toISOString()}::timestamptz)
         WHERE id = ${mediaId}::uuid AND user_id = ${member} AND deleted_at IS NULL`);
    },

    async restore(mediaId) {
      // P-1054 (M2): a restore undoes the member's delete only; a purge the pipeline or a moderator
      // scheduled (`purge_reason`) stays.
      await tx.execute(sql`
        UPDATE media_assets
           SET deleted_at = NULL,
               purge_after = CASE WHEN purge_reason IS NULL THEN NULL ELSE purge_after END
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
