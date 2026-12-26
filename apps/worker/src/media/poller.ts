import { MEDIA_PROCESS_JOB } from '@1minitman/contracts';
import { withWorkerTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { readWholeSetting } from '../config/settings';
import { MAX_ATTEMPTS_SETTING, PROCESSED_KIND_LIST, UNPROCESSED } from '../jobs/media-process';
import { enqueueOnce, type KeyedQueue } from '../platform/enqueue';

/*
 * The media pipeline's queue feed (MOD-04-WRK-01; agreed with MOD-04-API-04): the API cannot send
 * to pg-boss, so an asset it marks `processing` is the job. Each pass sends the oldest unprocessed
 * assets as `media.process` with the asset id as the singleton key, so a row already queued is not
 * queued twice. An asset waiting for a human (face match or moderation no longer pending) is not
 * sent again. The status predicate stays inside `idx_media_pipeline`. Only kinds `media.process`
 * handles are sent (P-0804): an asset of any other kind would be skipped by the job and stay
 * pending, and enough of them, oldest first, would fill every batch and starve the rest.
 *
 * P-1054 (TRX-830, M4): an asset is sent only once its wait after a failed attempt is over
 * (`next_process_at`) and while it has attempts left (`media.process.max_attempts`); a `failed` one
 * is no longer `processing`, so it is never sent again.
 */

export const MEDIA_POLL_BATCH = 50;
export const MEDIA_POLL_INTERVAL_MS = 5_000;

export type MediaQueue = KeyedQueue;

export const pollMediaPipeline = async (deps: {
  database: Database;
  queue: MediaQueue;
  batchSize?: number;
}): Promise<{ sent: number }> => {
  const maxAttempts = await readWholeSetting(deps.database, MAX_ATTEMPTS_SETTING);
  const rows = await withWorkerTx(deps.database, (tx) =>
    tx.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM media_assets
       WHERE ${UNPROCESSED} AND kind::text = ANY (${`{${PROCESSED_KIND_LIST.join(',')}}`}::text[])
         AND process_attempts < ${maxAttempts}
         AND (next_process_at IS NULL OR next_process_at <= now())
       ORDER BY created_at LIMIT ${deps.batchSize ?? MEDIA_POLL_BATCH}`),
  );
  let sent = 0;
  for (const { id } of rows) {
    if (await enqueueOnce(deps.queue, MEDIA_PROCESS_JOB, { media_id: id }, id)) sent += 1;
  }
  return { sent };
};
