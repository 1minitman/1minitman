import { ADMIN_NOTICE_LINKS } from '@1minitman/contracts';
import type { Database } from '@1minitman/db';

/**
 * Why a job ended without completing; `run_failed`: the job completed but what it ran failed, as a
 * `site.publish` build that was rolled back (P-0853, TRX-627); `permanent_refusal`: a webhook event
 * its consumer refused for good, which no retry can pass (P-1038, TRX-814); `item_stuck`: the job
 * completes, but one item it works on has kept failing past its job's stuck rule (P-1086,
 * TRX-862; the id is the item's); `not_configured`: the job completes, but the vendor it needs is
 * not configured (P-1120: `ip_rules.sync` with the Cloudflare placeholder in production; one a UTC
 * day, the id carrying the date).
 */
export type JobFailureReason =
  | 'retries_exhausted'
  | 'invalid_payload'
  | 'run_failed'
  | 'permanent_refusal'
  | 'item_stuck'
  | 'not_configured'
  | 'exclusive_lock_unavailable';

export interface JobFailure {
  job: string;
  /**
   * pg-boss job id (for `run_failed`, the id of what failed, as the publish run): one notification
   * per failed job, however often this is called.
   */
  jobId: string;
  reason: JobFailureReason;
}

/** Raises the `job.failed` console notification [ADM A04], [SQL admin_notifications]. */
export interface FailureNotifier {
  jobFailed(failure: JobFailure): Promise<{ notified: number }>;
}

/**
 * The permission whose holders receive `job.failed`: the one that opens the A31 Jobs page
 * (`jobs.read`, "View background jobs and queues" [SQL]). The recipient rule is not stated in a
 * source; GAP-MOD00-31 asks the owner to confirm it.
 */
export const JOB_FAILED_PERMISSION = 'jobs.read';
export const JOB_FAILED_TYPE = 'job.failed';
/**
 * GAP-MOD00-31 (P-1316, TRX-1090): a `job.failed` notice opens the A31 Jobs page, where the job's
 * last error and its counts are shown.
 */
export const JOB_FAILED_LINK = ADMIN_NOTICE_LINKS.jobs();

/** The dedupe key of one `job.failed`: one notification per job and id, however often raised. */
export const jobFailedKey = (job: string, jobId: string) => `${JOB_FAILED_TYPE}:${job}:${jobId}`;

/**
 * Writes one `admin_notifications` row per active admin who holds `jobs.read` through a role
 * that is not archived, revoked or expired. The title is the job name (an identifier, not copy);
 * the console words the notice from its type through the catalogue, and the link opens A31's
 * Jobs page. The dedupe key makes a repeated call a no-op.
 */
export const postgresFailureNotifier = (database: Database): FailureNotifier => ({
  async jobFailed({ job, jobId }) {
    const dedupeKey = jobFailedKey(job, jobId);
    const rows = await database.sql<{ admin_id: string }[]>`
      INSERT INTO admin_notifications (admin_id, type, title, link, dedupe_key)
      SELECT DISTINCT u.id, ${JOB_FAILED_TYPE}, ${job}, ${JOB_FAILED_LINK}, ${dedupeKey}
        FROM admin_users u
        JOIN admin_user_roles ur ON ur.admin_id = u.id
                                AND ur.revoked_at IS NULL
                                AND (ur.expires_at IS NULL OR ur.expires_at > now())
        JOIN admin_roles r ON r.id = ur.role_id AND r.archived_at IS NULL
        JOIN admin_role_permissions rp ON rp.role_id = r.id
                                      AND rp.permission_key = ${JOB_FAILED_PERMISSION}
       WHERE u.status = 'active'
      ON CONFLICT (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
      RETURNING admin_id`;
    return { notified: rows.length };
  },
});

/** P-0857 (TRX-631, ruling Q4): a library file's licence or consent expired under live content. */
export const MEDIA_EXPIRED_TYPE = 'cms.media_expired';
/** Who hears of an item with no active last editor: those who may publish it again. */
export const MEDIA_EXPIRED_FALLBACK_PERMISSION = 'content.publish';

export interface MediaExpiry {
  entityType: string;
  entityId: string;
  mediaId: string;
  /** `unpublished`: body use took the item down; `image_hidden`: a hero or Open Graph image. */
  action: 'unpublished' | 'image_hidden';
  /** The item's last editor (`updated_by`); null or inactive: every `content.publish` holder. */
  editorId: string | null;
}

/**
 * Writes the `cms.media_expired` notification [ADM A04]: to the item's last editor while active,
 * else to every active `content.publish` holder. Ids only, never a file name. One per media, item
 * and action, however often `media.expiry` finds it.
 */
export const notifyMediaExpired = async (
  database: Database,
  expiry: MediaExpiry,
): Promise<{ notified: number }> => {
  const dedupeKey = `${MEDIA_EXPIRED_TYPE}:${expiry.mediaId}:${expiry.entityType}:${expiry.entityId}:${expiry.action}`;
  const body =
    expiry.action === 'unpublished'
      ? `Media ${expiry.mediaId} expired: ${expiry.entityType} ${expiry.entityId} was unpublished.`
      : `Media ${expiry.mediaId} expired: ${expiry.entityType} ${expiry.entityId} shows no image until it is replaced.`;
  const rows = await database.sql<{ admin_id: string }[]>`
    WITH editor AS (
      SELECT u.id FROM admin_users u
       WHERE u.id = ${expiry.editorId}::uuid AND u.status = 'active'),
    fallback AS (
      SELECT DISTINCT u.id
        FROM admin_users u
        JOIN admin_user_roles ur ON ur.admin_id = u.id
                                AND ur.revoked_at IS NULL
                                AND (ur.expires_at IS NULL OR ur.expires_at > now())
        JOIN admin_roles r ON r.id = ur.role_id AND r.archived_at IS NULL
        JOIN admin_role_permissions rp ON rp.role_id = r.id
                                      AND rp.permission_key = ${MEDIA_EXPIRED_FALLBACK_PERMISSION}
       WHERE u.status = 'active' AND NOT EXISTS (SELECT 1 FROM editor))
    INSERT INTO admin_notifications (admin_id, type, title, body, dedupe_key)
    SELECT id, ${MEDIA_EXPIRED_TYPE}, ${expiry.entityType}, ${body}, ${dedupeKey}
      FROM (SELECT id FROM editor UNION SELECT id FROM fallback) AS recipients
    ON CONFLICT (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
    RETURNING admin_id`;
  return { notified: rows.length };
};
