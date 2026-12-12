import { withWorkerTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { MEDIA_TRANSCRIBE_JOB, UNTRANSCRIBED } from '../jobs/media-transcribe';
import type { MediaQueue } from './poller';

/*
 * The transcription feed (MOD-04-WRK-02, TRX-207), in the pattern of the media pipeline's poller:
 * nothing can send to pg-boss in the transaction that makes a voice prompt `active`, so an active
 * voice prompt with no transcript, and no attempt marked unavailable, is the job. Each pass sends
 * the oldest as `media.transcribe` with the asset id as the singleton key, so a row already queued
 * is not queued twice.
 */

export const TRANSCRIBE_POLL_BATCH = 20;
export const TRANSCRIBE_POLL_INTERVAL_MS = 15_000;

export const pollTranscriptions = async (deps: {
  database: Database;
  queue: MediaQueue;
  batchSize?: number;
}): Promise<{ sent: number }> => {
  const rows = await withWorkerTx(deps.database, (tx) =>
    tx.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM media_assets WHERE ${UNTRANSCRIBED}
       ORDER BY created_at LIMIT ${deps.batchSize ?? TRANSCRIBE_POLL_BATCH}`),
  );
  let sent = 0;
  for (const { id } of rows) {
    const jobId = await deps.queue.send(
      MEDIA_TRANSCRIBE_JOB,
      { media_id: id },
      { singletonKey: id },
    );
    if (jobId) sent += 1;
  }
  return { sent };
};
