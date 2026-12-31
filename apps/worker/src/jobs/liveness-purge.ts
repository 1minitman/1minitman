import type { Database } from '@1minitman/db';
import type { FieldCipher } from '@1minitman/storage';
import { readWholeSetting } from '../config/settings';
import {
  jobFailedKey,
  postgresFailureNotifier,
  type FailureNotifier,
} from '../platform/failure-notifier';
import { defineJob, type RetentionOutput } from '../platform/job';
import type { Logger } from '../platform/logger';
import { raiseStuckItems, STUCK_ITEM_HOURS } from '../platform/stuck-items';
import { LIVENESS_FACE_REF_COLUMN } from '../verification/aws-face';
import {
  placeholderLivenessVendor,
  type LivenessVendorDeletion,
} from '../verification/liveness-vendor';

/**
 * The legal ceiling on keeping a liveness video (MOD-06 plan §4.2: "after the decision, at most 30
 * days"). A code constant, not a setting: it bounds retention, it is not a tuning knob
 * (coordinator, 12 Dec 2026).
 */
export const LIVENESS_VIDEO_MAX_DAYS = 30;

/** Sessions considered per page; each one is settled on its own. */
export const LIVENESS_PURGE_BATCH = 100;

export const LIVENESS_PURGE_JOB = 'liveness.purge';

export interface LivenessPurgeOutcome {
  deleted: number;
  /** The vendor threw: retried on the next run. */
  failed: number;
  stopped: 'aborted' | null;
}

interface DueSession {
  id: string;
  vendor: string;
  vendor_session_id: string;
  created_at: string;
  /** P-1362: a FaceId the API kept and the template job never moved (migration 0364). */
  face_ref: Uint8Array | null;
}

/**
 * `liveness.purge` (MOD-06-WRK-02, P-0419; plan §4.2; TRX-231), daily: each liveness session's
 * video is deleted at the vendor once its application is decided (`approved`, `not_approved` or
 * `withdrawn`), and in any case once the session is `LIVENESS_VIDEO_MAX_DAYS` old, then
 * `video_deleted_at` is set. We hold no copy: the video lives only at the vendor.
 *
 * One keyset pass in `created_at` order, so a session that keeps failing never stalls the rest.
 * "Already gone" at the vendor counts as deleted, and the UPDATE sets the time only while it is
 * still empty, so a retry or a second worker changes nothing.
 */
export interface LivenessPurgeOptions {
  signal?: AbortSignal;
  /** Tests only: consider these members' sessions and no others (the suites share a database). */
  onlyUsers?: readonly string[];
  /** P-1086: `job.failed` for a stuck video; absent, none is written (the job passes it). */
  notifier?: FailureNotifier;
  /**
   * P-1362 (TRX-1137): opens a FaceId kept on a session (`vendor_face_ref_enc`) that never became a
   * template (consent withdrawn first, say), so it is deleted at AWS with the video. Without it,
   * such a session waits (counted failed) and its stuck alert follows.
   */
  cipher?: FieldCipher | null;
}

export const purgeLivenessVideos = async (
  database: Database,
  vendor: LivenessVendorDeletion,
  logger: Logger,
  options: LivenessPurgeOptions = {},
): Promise<LivenessPurgeOutcome> => {
  const outcome = await purgePass(database, vendor, logger, options);
  if (options.notifier) await alertStuckVideos(database, options.notifier, logger, options);
  return outcome;
};

/**
 * P-1086 (TRX-862; P-1082 #12): a video still not deleted `jobs.stuck_item_hours` after it became
 * due (its application decided, or the session 30 days old, whichever came first) raises
 * `job.failed` by the session's id, once. The session is still tried on every run.
 */
const alertStuckVideos = async (
  database: Database,
  notifier: FailureNotifier,
  logger: Logger,
  { onlyUsers }: LivenessPurgeOptions,
) => {
  const hours = await readWholeSetting(database, STUCK_ITEM_HOURS);
  const scope = onlyUsers ? [...onlyUsers] : null;
  const stuck = await database.sql<{ id: string }[]>`
    SELECT s.id::text AS id
      FROM liveness_sessions s
      LEFT JOIN badge_applications a ON a.id = s.badge_application_id
     WHERE s.video_deleted_at IS NULL
       AND LEAST(s.created_at + make_interval(days => ${LIVENESS_VIDEO_MAX_DAYS}::int),
                 CASE WHEN a.status IN ('approved', 'not_approved', 'withdrawn')
                      THEN COALESCE(a.decided_at, a.updated_at) END)
           <= now() - make_interval(hours => ${hours}::int)
       ${scope ? database.sql`AND s.user_id = ANY(${scope}::uuid[])` : database.sql``}
       AND NOT EXISTS (SELECT 1 FROM admin_notifications n
                        WHERE n.dedupe_key = ${jobFailedKey(LIVENESS_PURGE_JOB, '')} || s.id::text)
     ORDER BY s.created_at, s.id
     LIMIT ${LIVENESS_PURGE_BATCH}`;
  await raiseStuckItems(
    notifier,
    LIVENESS_PURGE_JOB,
    stuck.map((row) => row.id),
    logger,
  );
};

const purgePass = async (
  database: Database,
  vendor: LivenessVendorDeletion,
  logger: Logger,
  { signal, onlyUsers, cipher }: LivenessPurgeOptions,
): Promise<LivenessPurgeOutcome> => {
  const scope = onlyUsers ? [...onlyUsers] : null;
  const outcome: LivenessPurgeOutcome = { deleted: 0, failed: 0, stopped: null };
  let after: { at: string; id: string } | null = null;
  for (;;) {
    const page: DueSession[] = await database.sql<DueSession[]>`
      SELECT s.id::text AS id, s.vendor, s.vendor_session_id, s.vendor_face_ref_enc AS face_ref,
             to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
        FROM liveness_sessions s
        LEFT JOIN badge_applications a ON a.id = s.badge_application_id
       WHERE s.video_deleted_at IS NULL
         -- P-1058 (TRX-834; DB-06 §5 rule 1): a member under a legal hold keeps their evidence.
         AND NOT has_legal_hold('user', s.user_id)
         AND (s.created_at <= now() - make_interval(days => ${LIVENESS_VIDEO_MAX_DAYS}::int)
              OR a.status IN ('approved', 'not_approved', 'withdrawn'))
         ${scope ? database.sql`AND s.user_id = ANY(${scope}::uuid[])` : database.sql``}
         ${
           after
             ? database.sql`AND (s.created_at, s.id) > (${after.at}::timestamptz, ${after.id}::uuid)`
             : database.sql``
         }
       ORDER BY s.created_at, s.id
       LIMIT ${LIVENESS_PURGE_BATCH}`;
    if (page.length === 0) return outcome;
    for (const session of page) {
      if (signal?.aborted) return { ...outcome, stopped: 'aborted' };
      try {
        if (session.face_ref && session.face_ref.length > 0) {
          if (!cipher) throw new Error('field encryption is not configured');
          // P-1362: the face first, at AWS; a FaceId that will not open stays, and so does the row.
          await vendor.deleteTemplate({
            vendor: session.vendor,
            templateRef: await cipher.decrypt(
              LIVENESS_FACE_REF_COLUMN,
              session.id,
              session.face_ref,
            ),
            ...(signal ? { signal } : {}),
          });
        }
        await vendor.deleteSessionVideo({
          vendor: session.vendor,
          vendorSessionId: session.vendor_session_id,
          ...(signal ? { signal } : {}),
        });
      } catch (error) {
        outcome.failed += 1;
        logger.warn('liveness video deletion failed', {
          session_id: session.id,
          error: error instanceof Error ? error.name : 'unknown',
        });
        continue;
      }
      const done = await database.sql`
        UPDATE liveness_sessions SET video_deleted_at = now(), vendor_face_ref_enc = NULL
         WHERE id = ${session.id}::uuid AND video_deleted_at IS NULL`;
      if (done.count > 0) outcome.deleted += 1;
    }
    const last = page[page.length - 1]!;
    after = { at: last.created_at, id: last.id };
  }
};

export const createLivenessPurge = (options: {
  vendor: (database: Database) => LivenessVendorDeletion;
  /** P-1362: the field cipher, read when each run starts; absent, kept FaceIds wait. */
  cipher?: () => FieldCipher | null;
}) =>
  defineJob({
    name: LIVENESS_PURGE_JOB,
    async handle(_payload, { database, logger, signal }): Promise<RetentionOutput> {
      const outcome = await purgeLivenessVideos(database, options.vendor(database), logger, {
        ...(signal ? { signal } : {}),
        notifier: postgresFailureNotifier(database),
        cipher: options.cipher?.() ?? null,
      });
      logger.info('liveness.purge finished', { ...outcome });
      // P-1336 (GAP-MOD16-56): the session videos deleted at the vendor and marked with us.
      return { rows_affected: { liveness_media: outcome.deleted } };
    },
  });

/** The vendor, read when each run starts (GAP-MOD06-23: the placeholder until the AWS adapter). */
export const livenessVendorFromProcess = (): LivenessVendorDeletion =>
  placeholderLivenessVendor(process.env.APP_ENV?.trim() || 'local');
