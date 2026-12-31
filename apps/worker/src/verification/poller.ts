import { withWorkerTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { LIVENESS_TEMPLATE_JOB, TEMPLATE_DUE } from '../jobs/liveness-template';
import { enqueueOnce, type KeyedQueue } from '../platform/enqueue';
import type { LivenessVendorDeletion } from './liveness-vendor';
import {
  jobFailedKey,
  postgresFailureNotifier,
  type FailureNotifier,
} from '../platform/failure-notifier';

// The feed of `liveness.template` (P-0423): the API marks a session passed and enqueues nothing,
// so each pass sends the oldest passed sessions with no template yet, keyed by session.

export const LIVENESS_POLL_BATCH = 20;
export const LIVENESS_POLL_INTERVAL_MS = 10_000;

export const pollLivenessTemplates = async (deps: {
  database: Database;
  queue: KeyedQueue;
  batchSize?: number;
  /** P-1362: raises the face-not-kept alert; the console notification by default. */
  notifier?: FailureNotifier;
  /** P-1362: deletes an orphan FaceId at the vendor, read on each pass; absent, none is swept. */
  vendor?: () => LivenessVendorDeletion;
}): Promise<{ sent: number; alerted: number; orphans: number }> => {
  const rows = await withWorkerTx(deps.database, (tx) =>
    tx.execute<{ id: string }>(sql`
      SELECT ls.id::text AS id FROM liveness_sessions ls WHERE ${TEMPLATE_DUE}
       ORDER BY ls.completed_at LIMIT ${deps.batchSize ?? LIVENESS_POLL_BATCH}`),
  );
  let sent = 0;
  for (const { id } of rows) {
    if (await enqueueOnce(deps.queue, LIVENESS_TEMPLATE_JOB, { session_id: id }, id)) sent += 1;
  }
  const notifier = deps.notifier ?? postgresFailureNotifier(deps.database);
  const batch = deps.batchSize ?? LIVENESS_POLL_BATCH;
  const alerted = await alertFacesNotKept(deps.database, notifier, batch);
  const orphans = deps.vendor
    ? await sweepOrphanFaces(deps.database, deps.vendor(), notifier, batch)
    : 0;
  return { sent, alerted, orphans };
};

/**
 * P-1362 (review of #1295): a FaceId the member API indexed but could not record nor delete
 * (`orphan_face_id`) is deleted at AWS here and cleared. While the vendor refuses, the session
 * raises one `job.failed` (`item_stuck`, `orphan:<session id>`) and the next pass tries again.
 * Returns how many were deleted.
 */
export const sweepOrphanFaces = async (
  database: Database,
  vendor: LivenessVendorDeletion,
  notifier: FailureNotifier,
  batchSize: number = LIVENESS_POLL_BATCH,
): Promise<number> => {
  const rows = await database.sql<{ id: string; vendor: string; face_id: string }[]>`
    SELECT id::text AS id, vendor, orphan_face_id AS face_id FROM liveness_sessions
     WHERE orphan_face_id IS NOT NULL
     ORDER BY created_at, id
     LIMIT ${batchSize}`;
  let deleted = 0;
  for (const row of rows) {
    try {
      await vendor.deleteTemplate({
        vendor: row.vendor,
        templateRef: new TextEncoder().encode(row.face_id),
      });
    } catch {
      await notifier.jobFailed({
        job: LIVENESS_TEMPLATE_JOB,
        jobId: `orphan:${row.id}`,
        reason: 'item_stuck',
      });
      continue;
    }
    const done = await database.sql`
      UPDATE liveness_sessions SET orphan_face_id = NULL
       WHERE id = ${row.id}::uuid AND orphan_face_id = ${row.face_id}`;
    deleted += done.count;
  }
  return deleted;
};

/**
 * P-1362 (TRX-1137): a face check whose face could not be kept (no reference image from AWS, no
 * face indexed, or a FaceId that could not be sealed or opened; `face_index_failed_at`) went to
 * manual review, never passed. Each raises one `job.failed` (`item_stuck`, the session's id), so a
 * person knows to look at it or ask the member to re-verify (coordinator, 31 Dec 2026).
 */
export const alertFacesNotKept = async (
  database: Database,
  notifier: FailureNotifier,
  batchSize: number = LIVENESS_POLL_BATCH,
): Promise<number> => {
  const rows = await database.sql<{ id: string }[]>`
    SELECT ls.id::text AS id FROM liveness_sessions ls
     WHERE ls.face_index_failed_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM admin_notifications n
                        WHERE n.dedupe_key = ${jobFailedKey(LIVENESS_TEMPLATE_JOB, '')} || ls.id::text)
     ORDER BY ls.face_index_failed_at, ls.id
     LIMIT ${batchSize}`;
  for (const { id } of rows) {
    await notifier.jobFailed({ job: LIVENESS_TEMPLATE_JOB, jobId: id, reason: 'item_stuck' });
  }
  return rows.length;
};
