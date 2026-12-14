import type { Database } from '@1minitman/db';
import type { FailureNotifier } from '../platform/failure-notifier';

// `webhooks.retry` (MOD-10-WRK-01, P-0521; plan §4.2; TRX-309; GAP-MOD10-68, GAP-MOD10-69). Every
// minute: a billing webhook event whose processing failed is put back to `received` once its
// backoff has passed, so its provider's own sync job (`billing.sync`) processes it again; the
// retry is a scheduler, never a second apply path. The backoff doubles from
// `webhooks.retry_backoff_seconds` after each attempt (60, 120, 240, 480 s by default).
// - A refusal `billing.sync` marked `permanent` in the attempt log (an unknown member, a transfer
//   for an admin, an unknown product, …) can never pass: it is never retried and stays `failed`
//   for an admin (A19 replay).
// - After `webhooks.retry_max_attempts` attempts the event stays `failed` and the `job.failed`
//   console notification is raised once for it (its dedupe key holds the event's id).
// Billing providers only (coordinator, D5): the other providers' events are left alone
// (GAP-MOD10-68). Only correctly signed events are ever touched.

/** The providers whose failed events this job retries. */
export const RETRY_PROVIDERS = ['revenuecat', 'flutterwave'] as const;
/** Events considered per run. */
export const RETRY_BATCH = 100;

export const MAX_ATTEMPTS_KEY = 'webhooks.retry_max_attempts';
export const BACKOFF_KEY = 'webhooks.retry_backoff_seconds';
const BOUNDS: Record<string, [number, number]> = {
  [MAX_ATTEMPTS_KEY]: [1, 10],
  [BACKOFF_KEY]: [10, 3600],
};

export interface RetryOutcome {
  requeued: number;
  /** At the attempt cap: alerted (once per event) and left failed. */
  exhausted: number;
  /** Marked permanent by `billing.sync`: never retried. */
  permanent: number;
}

/** A whole number within the key's bounds, or the job fails (never a guess). */
export const parseRetrySetting = (key: string, value: unknown): number => {
  const [min, max] = BOUNDS[key] ?? [1, 1];
  if (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max) {
    return value;
  }
  throw new Error(`${key} must be a whole number from ${min} to ${max}`);
};

/** When an event that failed at `lastAt` after `attempts` attempts may be tried again. */
export const nextAttemptAt = (lastAt: Date, attempts: number, backoffSeconds: number): Date =>
  new Date(lastAt.getTime() + backoffSeconds * 1000 * 2 ** Math.max(0, attempts - 1));

interface AttemptEntry {
  at?: string;
  error?: string;
  permanent?: boolean;
}

const setting = async (database: Database, key: string): Promise<number> => {
  const rows = await database.sql<{ value: unknown }[]>`
    SELECT value FROM remote_config WHERE key = ${key}`;
  if (rows.length === 0) throw new Error(`${key} is missing`);
  return parseRetrySetting(key, rows[0]!.value);
};

export const retryFailedWebhooks = async (
  deps: { database: Database; notifier: FailureNotifier },
  {
    now: clock = () => new Date(),
    onlyEvents,
  }: {
    now?: () => Date;
    /** Tests only: consider these events and no others (the suites share a database). */
    onlyEvents?: readonly string[];
  } = {},
): Promise<RetryOutcome> => {
  const { database } = deps;
  const now = clock();
  const maxAttempts = await setting(database, MAX_ATTEMPTS_KEY);
  const backoff = await setting(database, BACKOFF_KEY);
  const outcome: RetryOutcome = { requeued: 0, exhausted: 0, permanent: 0 };
  const exhausted: string[] = [];

  await database.sql.begin(async (tx) => {
    const scoped = onlyEvents ? tx`AND id = ANY(${[...onlyEvents]}::uuid[])` : tx``;
    const failed = await tx<
      { id: string; attempts: number; received_at: string; log: AttemptEntry[] }[]
    >`
      SELECT id::text AS id, attempts::int AS attempts, received_at::text AS received_at,
             attempt_log AS log
        FROM webhook_events
       WHERE status = 'failed' AND signature_valid
         AND provider = ANY(${[...RETRY_PROVIDERS]}::text[]) ${scoped}
       ORDER BY received_at, id
       LIMIT ${RETRY_BATCH}
       FOR UPDATE SKIP LOCKED`;
    const due: string[] = [];
    for (const row of failed) {
      const last = row.log.at(-1);
      if (last?.permanent === true) {
        outcome.permanent += 1;
        continue;
      }
      if (row.attempts >= maxAttempts) {
        exhausted.push(row.id);
        continue;
      }
      const lastAt = new Date(last?.at ?? row.received_at);
      if (nextAttemptAt(lastAt, row.attempts, backoff) <= now) due.push(row.id);
    }
    if (due.length > 0) {
      await tx`
        UPDATE webhook_events SET status = 'received'
         WHERE id = ANY(${due}::uuid[]) AND status = 'failed'`;
    }
    outcome.requeued = due.length;
  });

  for (const id of exhausted) {
    // One console notification per event, however often the job sees it.
    await deps.notifier.jobFailed({
      job: 'webhooks.retry',
      jobId: id,
      reason: 'retries_exhausted',
    });
    outcome.exhausted += 1;
  }
  return outcome;
};
