import type { Database } from '@1minitman/db';
import {
  createFieldCipher,
  fieldKeySourceFromEnv,
  FieldEncryptionUnavailableError,
  type FieldCipher,
} from '@1minitman/storage';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';
import {
  placeholderLivenessVendor,
  type LivenessVendorDeletion,
} from '../verification/liveness-vendor';

/** The sealed column's label for the field cipher (P-0423 names it FACE_TEMPLATE_REF_COLUMN). */
export const FACE_TEMPLATE_REF_COLUMN = 'face_templates.vendor_template_ref_enc';

/** Templates considered per page; each one is settled in its own statement. */
export const FACE_TEMPLATE_DELETE_BATCH = 50;

export interface FaceTemplateDeleteDeps {
  vendor: LivenessVendorDeletion;
  /** Null when no field key is set: nothing can be opened, so the run waits. */
  cipher: FieldCipher | null;
}

/**
 * The ban hold (interim, coordinator 12 Dec 2026, pending DEC-021; TRX-225): a template a ban holds
 * as evidence (`retained_for_ban`, rule 13's retention) stays at the vendor and with us after a
 * withdrawal. Set to false to delete regardless: this one line is the whole switch.
 */
export const BAN_HOLD_KEEPS_TEMPLATE = true;

export interface FaceTemplateDeleteOutcome {
  deleted: number;
  /** Withdrawn templates kept because a ban holds them (BAN_HOLD_KEEPS_TEMPLATE); counted each run. */
  heldForBan: number;
  /** The vendor threw: retried on the next run. */
  failed: number;
  /** The sealed reference would not open (edited or wrong key): logged, left for a person. */
  unreadable: number;
  /** The run stopped early: no field key, or the worker is stopping. */
  stopped: 'no_field_key' | 'aborted' | null;
}

interface WaitingRow {
  user_id: string;
  vendor: string;
  ref: Uint8Array;
  deleted_at: string;
}

/**
 * Rule 21 at the vendor (MOD-06-API-06, P-0416; TRX-225). A consent withdrawal marks the member's
 * template (`face_templates.deleted_at`, in the API's transaction); this deletes each marked
 * template at the vendor, then records `vendor_deleted_at` and drops what we still held of it (the
 * sealed reference becomes empty, the duplicate-face fingerprint null).
 *
 * - One pass in `deleted_at` order (keyset), so a row that keeps failing never stalls the rest.
 * - Idempotent: the vendor treats "already gone" as success, and the UPDATE re-checks that the row
 *   is still marked and still waiting, so a second worker or a retry changes nothing. A template
 *   enrolled again between the read and the UPDATE is left alone.
 * - While BAN_HOLD_KEEPS_TEMPLATE holds, `retained_for_ban` rows are not touched (a ban holds the
 *   template as evidence) and each run counts them. The hold is read again right before each
 *   vendor call (P-1026), so a ban placed while the run works through its page still keeps it.
 * - No field key: the run stops before calling the vendor and the rows wait. A reference that will
 *   not open is logged by member id and skipped; the vendor throwing is logged and retried.
 */
export const deleteWithdrawnTemplates = async (
  database: Database,
  deps: FaceTemplateDeleteDeps,
  logger: Logger,
  {
    signal,
    onlyUsers,
  }: {
    signal?: AbortSignal;
    /** Tests only: consider these members' templates and no others (the suites share a database). */
    onlyUsers?: readonly string[];
  } = {},
): Promise<FaceTemplateDeleteOutcome> => {
  const scope = onlyUsers ? [...onlyUsers] : null;
  const scoped = scope ? database.sql`AND user_id = ANY(${scope}::uuid[])` : database.sql``;
  const banHold = BAN_HOLD_KEEPS_TEMPLATE ? database.sql`AND NOT retained_for_ban` : database.sql``;
  const [held] = BAN_HOLD_KEEPS_TEMPLATE
    ? await database.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM face_templates
         WHERE deleted_at IS NOT NULL AND vendor_deleted_at IS NULL AND retained_for_ban ${scoped}`
    : [{ n: 0 }];
  const outcome: FaceTemplateDeleteOutcome = {
    deleted: 0,
    heldForBan: held?.n ?? 0,
    failed: 0,
    unreadable: 0,
    stopped: null,
  };
  let after: { at: string; id: string } | null = null;
  for (;;) {
    const page: WaitingRow[] = await database.sql<WaitingRow[]>`
      SELECT user_id::text AS user_id, vendor, vendor_template_ref_enc AS ref,
             to_char(deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS deleted_at
        FROM face_templates
       WHERE deleted_at IS NOT NULL AND vendor_deleted_at IS NULL ${banHold} ${scoped}
         ${
           after
             ? database.sql`AND (deleted_at, user_id) > (${after.at}::timestamptz, ${after.id}::uuid)`
             : database.sql``
         }
       ORDER BY deleted_at, user_id
       LIMIT ${FACE_TEMPLATE_DELETE_BATCH}`;
    if (page.length === 0) return outcome;
    for (const row of page) {
      if (signal?.aborted) return { ...outcome, stopped: 'aborted' };
      if (!deps.cipher) return { ...outcome, stopped: 'no_field_key' };
      let templateRef: Uint8Array;
      try {
        templateRef = await deps.cipher.decrypt(FACE_TEMPLATE_REF_COLUMN, row.user_id, row.ref);
      } catch (error) {
        if (error instanceof FieldEncryptionUnavailableError) {
          return { ...outcome, stopped: 'no_field_key' };
        }
        outcome.unreadable += 1;
        logger.error('face template reference unreadable', { user_id: row.user_id });
        continue;
      }
      // P-1026 (TRX-802): the page was read before this row's turn; a ban that has since put a
      // hold on the template keeps it, so the hold is read again right before the vendor call.
      if (BAN_HOLD_KEEPS_TEMPLATE) {
        const [still] = await database.sql<{ held: boolean }[]>`
          SELECT retained_for_ban AS held FROM face_templates
           WHERE user_id = ${row.user_id}::uuid AND deleted_at = ${row.deleted_at}::timestamptz
             AND vendor_deleted_at IS NULL`;
        if (!still || still.held) {
          if (still) outcome.heldForBan += 1;
          continue;
        }
      }
      try {
        await deps.vendor.deleteTemplate({
          vendor: row.vendor,
          templateRef,
          ...(signal ? { signal } : {}),
        });
      } catch (error) {
        outcome.failed += 1;
        logger.warn('face template vendor deletion failed', {
          user_id: row.user_id,
          error: error instanceof Error ? error.name : 'unknown',
        });
        continue;
      }
      const done = await database.sql`
        UPDATE face_templates
           SET vendor_deleted_at = now(), vendor_template_ref_enc = '\\x'::bytea,
               dedupe_fingerprint = NULL
         WHERE user_id = ${row.user_id}::uuid AND deleted_at = ${row.deleted_at}::timestamptz
           AND vendor_deleted_at IS NULL ${banHold}`;
      if (done.count > 0) outcome.deleted += 1;
    }
    const last = page[page.length - 1]!;
    after = { at: last.deleted_at, id: last.user_id };
  }
};

/** The vendor and the cipher, read when each run starts, so a worker without them still starts. */
export const faceTemplateDeleteFromProcess = (
  env: Record<string, string | undefined> = process.env,
): FaceTemplateDeleteDeps => {
  const appEnv = env.APP_ENV?.trim() || 'local';
  const source = fieldKeySourceFromEnv({
    APP_ENV: appEnv,
    FIELD_ENCRYPTION_KEY: env.FIELD_ENCRYPTION_KEY?.trim() ?? '',
    AWS_REGION: env.AWS_REGION?.trim() ?? '',
    AWS_ACCESS_KEY_ID: env.AWS_ACCESS_KEY_ID?.trim() ?? '',
    AWS_SECRET_ACCESS_KEY: env.AWS_SECRET_ACCESS_KEY?.trim() ?? '',
    AWS_KMS_KEY_ID: env.AWS_KMS_KEY_ID?.trim() ?? '',
  });
  return {
    vendor: placeholderLivenessVendor(appEnv),
    cipher: source ? createFieldCipher(source) : null,
  };
};

export const createFaceTemplateDelete = (options: { deps: () => FaceTemplateDeleteDeps }) =>
  defineJob({
    name: 'face_template.delete',
    async handle(_payload, { database, logger, signal }) {
      const outcome = await deleteWithdrawnTemplates(
        database,
        options.deps(),
        logger,
        signal ? { signal } : {},
      );
      logger.info('face_template.delete finished', { ...outcome });
    },
  });
