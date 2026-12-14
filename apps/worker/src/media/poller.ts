import { MEDIA_PROCESS_JOB } from '@1minitman/contracts';
import { withWorkerTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { PgBoss } from 'pg-boss';
import { UNPROCESSED } from '../jobs/media-process';

/*
 * The media pipeline's queue feed (MOD-04-WRK-01; agreed with MOD-04-API-04): the API cannot send
 * to pg-boss, so an asset it marks `processing` is the job. Each pass sends the oldest unprocessed
 * assets as `media.process` with the asset id as the singleton key, so a row already queued is not
 * queued twice. An asset waiting for a human (face match or moderation no longer pending) is not
 * sent again. The status predicate stays inside `idx_media_pipeline`.
 */

export const MEDIA_POLL_BATCH = 50;
export const MEDIA_POLL_INTERVAL_MS = 5_000;

export type MediaQueue = Pick<PgBoss, 'send'>;

export const pollMediaPipeline = async (deps: {
  database: Database;
  queue: MediaQueue;
  batchSize?: number;
}): Promise<{ sent: number }> => {
  const rows = await withWorkerTx(deps.database, (tx) =>
    tx.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM media_assets WHERE ${UNPROCESSED}
       ORDER BY created_at LIMIT ${deps.batchSize ?? MEDIA_POLL_BATCH}`),
  );
  let sent = 0;
  for (const { id } of rows) {
    const jobId = await deps.queue.send(MEDIA_PROCESS_JOB, { media_id: id }, { singletonKey: id });
    if (jobId) sent += 1;
  }
  return { sent };
};
