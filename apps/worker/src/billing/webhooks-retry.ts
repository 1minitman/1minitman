import type { Database } from '@1minitman/db';
import type { FailureNotifier } from '../platform/failure-notifier';

// `webhooks.retry` (MOD-10-WRK-01, P-0521; plan §4.2; TRX-309; GAP-MOD10-68, GAP-MOD10-69). Every
// minute: a billing webhook event whose processing failed is put back to `received` once its
// backoff has passed, so its provider's own sync job (`billing.sync`) processes it again; the
// retry is a scheduler, never a second apply path. The backoff doubles from
// `webhooks.retry_backoff_seconds` after each attempt (60, 120, 240, 480 s by default).
// - A refusal `billing.sync` marked `permanent` in the attempt log (an unknown member, a transfer
//   for an admin, an unknown product, …) can never pass: it is never retried and stays `failed`
//   for an admin (A19 replay). The `job.failed` console notification is raised once for it
//   (P-1038, TRX-814, L7), so a refusal no longer sits unseen until someone opens A19.
// - After `webhooks.retry_max_attempts` attempts the event stays `failed` and the `job.failed`
//   console notification is raised once for it (its dedupe key holds the event's id).
// P-1038 (L3) adds Resend and Twilio to the billing providers (coordinator, D5, GAP-MOD10-68), with
// the same bounds: their consumers are safe to run again. `notifications.deliver` takes a Resend
// event back from `received` and re-applies it (the suppression upsert keeps a row already
// written; a failed write is undone in its savepoint). `take_trusted_reply()` marks a Twilio reply
// failed only for an unreadable payload, before it writes anything; any other error rolls its one
// transaction back and leaves the row `received`. So a retried event fails again (unreadable,
// alerted at the cap) or applies once.
// Only correctly signed events are ever touched; Termii receipts are stored `ignored` (L2).

/** The providers whose failed events this job retries (the names `webhook_events` stores). */
export const RETRY_PROVIDERS = ['revenuecat', 'flutterwave', 'resend', 'twilio'] as const;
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
  /** Of those, alerted in this run (once per event, P-1038). */
  refused: number;
}

/** A whole number within the key's bounds, or the job fails (never a guess). */
export const parseRetrySetting = (key: string, value: unknown): number => {
  const [min, max] = BOUNDS[key] ?? [1, 1];
  if (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max) {
    return value;
  }
  throw new Error(`${key} must be a whole number from ${min} to ${max}`);
};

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
  const outcome: RetryOutcome = { requeued: 0, exhausted: 0, permanent: 0, refused: 0 };

  const scoped = onlyEvents
    ? database.sql`AND id = ANY(${[...onlyEvents]}::uuid[])`
    : database.sql``;
  // Every filter is in SQL, so events that will never be retried (permanent, or at the cap) never
  // fill a batch ahead of one that will (review of #510).
  const retryable = database.sql`
    status = 'failed' AND signature_valid
    AND provider = ANY(${[...RETRY_PROVIDERS]}::text[])
    AND NOT COALESCE((attempt_log -> -1 ->> 'permanent')::boolean, false) ${scoped}`;

  outcome.requeued = (
    await database.sql<{ id: string }[]>`
      WITH due AS (
        SELECT id FROM webhook_events
         WHERE ${retryable} AND attempts < ${maxAttempts}
           AND COALESCE((attempt_log -> -1 ->> 'at')::timestamptz, received_at)
               + make_interval(secs => ${backoff} * power(2, GREATEST(attempts - 1, 0)))
               <= ${now.toISOString()}::timestamptz
         ORDER BY received_at, id
         LIMIT ${RETRY_BATCH}
         FOR UPDATE SKIP LOCKED)
      UPDATE webhook_events w SET status = 'received'
        FROM due WHERE w.id = due.id
      RETURNING w.id::text AS id`
  ).length;

  // At the cap and not yet alerted: one console notification each (the notifier's dedupe key is
  // `job.failed:webhooks.retry:<id>`, so an alerted event is not considered again).
  const exhausted = await database.sql<{ id: string }[]>`
    SELECT id::text AS id FROM webhook_events
     WHERE ${retryable} AND attempts >= ${maxAttempts}
       AND NOT EXISTS (SELECT 1 FROM admin_notifications n
                        WHERE n.dedupe_key = 'job.failed:webhooks.retry:' || webhook_events.id::text)
     ORDER BY received_at, id
     LIMIT ${RETRY_BATCH}`;
  for (const { id } of exhausted) {
    await deps.notifier.jobFailed({
      job: 'webhooks.retry',
      jobId: id,
      reason: 'retries_exhausted',
    });
    outcome.exhausted += 1;
  }

  // P-1038 (L7): a permanent refusal is alerted once too, by the same notification and dedupe key
  // (an event is either at the cap or refused, so one key per event is enough).
  const refused = await database.sql<{ id: string }[]>`
    SELECT id::text AS id FROM webhook_events
     WHERE status = 'failed' AND signature_valid
       AND provider = ANY(${[...RETRY_PROVIDERS]}::text[])
       AND COALESCE((attempt_log -> -1 ->> 'permanent')::boolean, false) ${scoped}
       AND NOT EXISTS (SELECT 1 FROM admin_notifications n
                        WHERE n.dedupe_key = 'job.failed:webhooks.retry:' || webhook_events.id::text)
     ORDER BY received_at, id
     LIMIT ${RETRY_BATCH}`;
  for (const { id } of refused) {
    await deps.notifier.jobFailed({
      job: 'webhooks.retry',
      jobId: id,
      reason: 'permanent_refusal',
    });
    outcome.refused += 1;
  }

  const [permanent] = await database.sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM webhook_events
     WHERE status = 'failed' AND signature_valid
       AND provider = ANY(${[...RETRY_PROVIDERS]}::text[])
       AND COALESCE((attempt_log -> -1 ->> 'permanent')::boolean, false) ${scoped}`;
  outcome.permanent = permanent?.n ?? 0;
  return outcome;
};
