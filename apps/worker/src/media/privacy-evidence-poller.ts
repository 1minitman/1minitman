import { withWorkerTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { PgBoss } from 'pg-boss';
import {
  EVIDENCE_UNPROCESSED,
  PRIVACY_EVIDENCE_PROCESS_JOB,
} from '../jobs/privacy-evidence-process';

/*
 * The queue feed of `privacy_evidence.process` (P-0759; TRX-536), as the media pipeline's
 * (media/poller.ts): the admin API cannot send to pg-boss, so a privacy evidence row it marks
 * `processing` is the job. Each pass sends the oldest such rows with the row id as the singleton
 * key, so a row already queued is not queued twice.
 */

export const PRIVACY_EVIDENCE_POLL_BATCH = 50;
export const PRIVACY_EVIDENCE_POLL_INTERVAL_MS = 5_000;

export type PrivacyEvidenceQueue = Pick<PgBoss, 'send'>;

export const pollPrivacyEvidence = async (deps: {
  database: Database;
  queue: PrivacyEvidenceQueue;
  batchSize?: number;
}): Promise<{ sent: number }> => {
  const rows = await withWorkerTx(deps.database, (tx) =>
    tx.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM privacy_evidence WHERE ${EVIDENCE_UNPROCESSED}
       ORDER BY created_at, id LIMIT ${deps.batchSize ?? PRIVACY_EVIDENCE_POLL_BATCH}`),
  );
  let sent = 0;
  for (const { id } of rows) {
    const jobId = await deps.queue.send(
      PRIVACY_EVIDENCE_PROCESS_JOB,
      { evidence_id: id },
      { singletonKey: id },
    );
    if (jobId) sent += 1;
  }
  return { sent };
};
