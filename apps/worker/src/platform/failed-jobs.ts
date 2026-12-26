import type { Database } from '@1minitman/db';
import { jobFailedKey, type FailureNotifier } from './failure-notifier';
import type { Logger } from './logger';

// P-1086 (TRX-862; P-1082 survey #13): a job attempt that times out, or whose worker dies, ends in
// pg-boss's `failed` state (pg-boss 12 has no `expired` state) without passing runAttempt, so it
// raised no `job.failed`. This poll, every minute, reads the jobs that failed in the last hour
// from `pgboss.job` through the queue login (read only: it never writes or deletes there) and
// raises `job.failed` for each through the worker login. The dedupe key is the one runAttempt
// uses (`job.failed:<name>:<id>`), so a failure runAttempt already reported is skipped, and a
// second pass over the same hour writes nothing. It cannot fire with the whole worker down (the
// heartbeat of P-1087 covers that).

export const FAILED_JOBS_POLL_INTERVAL_MS = 60_000;
/** How far back each pass looks: an hour, so a worker restart or a missed pass loses nothing. */
export const FAILED_JOBS_LOOKBACK_MINUTES = 60;
/** Failed jobs read per pass. */
export const FAILED_JOBS_BATCH = 500;

/** The read the poll needs from pg-boss's handle (`boss.getDb()`). */
export interface QueueReader {
  executeSql(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

export interface FailedJobsDeps {
  queue: QueueReader;
  database: Database;
  notifier: FailureNotifier;
  logger?: Logger;
  /** Tests only: these queues and no others (the database is shared in CI). */
  onlyNames?: readonly string[];
  /** Tests only: rows per page (default FAILED_JOBS_BATCH). */
  batchSize?: number;
  /** Tests only: the most failures reported in one pass (default FAILED_JOBS_MAX_PER_PASS). */
  maxPerPass?: number;
}

/**
 * The most failures one pass reports (review of #1049). Pages go on past failures already reported
 * (to the end of the lookback window), so a burst larger than a page is never stuck re-reading the
 * same known rows; a backlog larger than this is reported over the next passes.
 */
export const FAILED_JOBS_MAX_PER_PASS = 5000;

/** pg-boss's own queues (`__pgboss__…`) are its internals, not jobs of the catalogue. */
const FAILED_JOBS_SQL = `
  SELECT id::text AS id, name, completed_on::text AS completed_on FROM pgboss.job
   WHERE state = 'failed'
     AND completed_on > now() - make_interval(mins => $1::int)
     AND left(name, 9) <> '__pgboss_'
     AND ($2::text[] IS NULL OR name = ANY($2::text[]))
     AND ($4::timestamptz IS NULL OR (completed_on, id) < ($4::timestamptz, $5::uuid))
   ORDER BY completed_on DESC, id DESC
   LIMIT $3::int`;

export const reportFailedQueueJobs = async (
  deps: FailedJobsDeps,
): Promise<{ failed: number; reported: number }> => {
  const batch = deps.batchSize ?? FAILED_JOBS_BATCH;
  const ceiling = deps.maxPerPass ?? FAILED_JOBS_MAX_PER_PASS;
  let after: { completedOn: string; id: string } | null = null;
  let failedTotal = 0;
  let reported = 0;
  // Newest first, page by page (keyset on completed_on and id), until a page is short or the
  // ceiling is reached: failures already reported are skipped, never re-read for ever.
  while (reported < ceiling) {
    const { rows } = await deps.queue.executeSql(FAILED_JOBS_SQL, [
      FAILED_JOBS_LOOKBACK_MINUTES,
      deps.onlyNames ? [...deps.onlyNames] : null,
      batch,
      after?.completedOn ?? null,
      after?.id ?? null,
    ]);
    const failed = rows as { id: string; name: string; completed_on: string }[];
    if (failed.length === 0) break;
    failedTotal += failed.length;
    const keys = failed.map((job) => jobFailedKey(job.name, job.id));
    const seen = await deps.database.sql<{ dedupe_key: string }[]>`
      SELECT DISTINCT dedupe_key FROM admin_notifications WHERE dedupe_key = ANY(${keys}::text[])`;
    const known = new Set(seen.map((row) => row.dedupe_key));
    for (const job of failed) {
      if (known.has(jobFailedKey(job.name, job.id))) continue;
      if (reported >= ceiling) break;
      const { notified } = await deps.notifier.jobFailed({
        job: job.name,
        jobId: job.id,
        reason: 'retries_exhausted',
      });
      reported += 1;
      deps.logger?.warn('failed job reported by the poll', { job: job.name, id: job.id, notified });
    }
    const last = failed[failed.length - 1]!;
    after = { completedOn: last.completed_on, id: last.id };
    if (failed.length < batch) break;
  }
  return { failed: failedTotal, reported };
};
