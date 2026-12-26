import type { Database } from '@1minitman/db';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';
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
export const purgeLivenessVideos = async (
  database: Database,
  vendor: LivenessVendorDeletion,
  logger: Logger,
  {
    signal,
    onlyUsers,
  }: {
    signal?: AbortSignal;
    /** Tests only: consider these members' sessions and no others (the suites share a database). */
    onlyUsers?: readonly string[];
  } = {},
): Promise<LivenessPurgeOutcome> => {
  const scope = onlyUsers ? [...onlyUsers] : null;
  const outcome: LivenessPurgeOutcome = { deleted: 0, failed: 0, stopped: null };
  let after: { at: string; id: string } | null = null;
  for (;;) {
    const page: DueSession[] = await database.sql<DueSession[]>`
      SELECT s.id::text AS id, s.vendor, s.vendor_session_id,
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
        UPDATE liveness_sessions SET video_deleted_at = now()
         WHERE id = ${session.id}::uuid AND video_deleted_at IS NULL`;
      if (done.count > 0) outcome.deleted += 1;
    }
    const last = page[page.length - 1]!;
    after = { at: last.created_at, id: last.id };
  }
};

export const createLivenessPurge = (options: { vendor: () => LivenessVendorDeletion }) =>
  defineJob({
    name: 'liveness.purge',
    async handle(_payload, { database, logger, signal }) {
      const outcome = await purgeLivenessVideos(
        database,
        options.vendor(),
        logger,
        signal ? { signal } : {},
      );
      logger.info('liveness.purge finished', { ...outcome });
    },
  });

/** The vendor, read when each run starts (GAP-MOD06-23: the placeholder until the AWS adapter). */
export const livenessVendorFromProcess = (): LivenessVendorDeletion =>
  placeholderLivenessVendor(process.env.APP_ENV?.trim() || 'local');
