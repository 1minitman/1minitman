import { withWorkerTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { LIVENESS_TEMPLATE_JOB, TEMPLATE_DUE } from '../jobs/liveness-template';
import { enqueueOnce, type KeyedQueue } from '../platform/enqueue';

// The feed of `liveness.template` (P-0423): the API marks a session passed and enqueues nothing,
// so each pass sends the oldest passed sessions with no template yet, keyed by session.

export const LIVENESS_POLL_BATCH = 20;
export const LIVENESS_POLL_INTERVAL_MS = 10_000;

export const pollLivenessTemplates = async (deps: {
  database: Database;
  queue: KeyedQueue;
  batchSize?: number;
}): Promise<{ sent: number }> => {
  const rows = await withWorkerTx(deps.database, (tx) =>
    tx.execute<{ id: string }>(sql`
      SELECT ls.id::text AS id FROM liveness_sessions ls WHERE ${TEMPLATE_DUE}
       ORDER BY ls.completed_at LIMIT ${deps.batchSize ?? LIVENESS_POLL_BATCH}`),
  );
  let sent = 0;
  for (const { id } of rows) {
    if (await enqueueOnce(deps.queue, LIVENESS_TEMPLATE_JOB, { session_id: id }, id)) sent += 1;
  }
  return { sent };
};
