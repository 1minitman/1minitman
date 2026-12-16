import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';

// Throttles (MOD-11 rule 10; GAP-MOD11-01 TRX-081; MOD-11-WRK-02b, TRX-192). Each template's
// `throttle` (migration 0033) is read here and decided inside the claim transaction from the
// outbox itself, not from the Redis key plan section 3.3 names (TRX-192 (7)): a decision is then
// atomic with the send and survives a Redis loss. Siblings are the rows of the same recipient,
// template and channel; one per-recipient advisory lock makes two runs on siblings decide one
// after the other, so exactly one of them sends.

export type Throttle =
  | { kind: 'instant' }
  | { kind: 'batch'; window_seconds: number }
  | { kind: 'collapse'; by: string }
  | { kind: 'daily'; local_time?: string }
  | { kind: 'once'; by?: string; window_seconds?: number }
  | { kind: 'schedule'; days: number[] };

export type Decision =
  | { kind: 'send' }
  /** Another run held the recipient's lock past the bound: nothing written, the row waits. */
  | { kind: 'busy' }
  | { kind: 'suppress'; reason: 'batched' | 'collapsed' | 'daily_limit' | 'once' }
  | { kind: 'hold'; status: 'batched' | 'throttled'; until: string };

/** The facts of a row a throttle needs. */
export interface ThrottledRow {
  id: string;
  channel: string;
  user_id: string | null;
  recipient_hash: Uint8Array | null;
  template_code: string | null;
  collapse_key: string | null;
  dedupe_key: string | null;
  created_at: string | Date;
  throttle: Throttle | null;
}

/** How long a run waits for the recipient's lock before leaving the row to the next run. */
export const RECIPIENT_LOCK_TIMEOUT_MS = 5_000;

/** "Now" for every throttle decision: the database's, or a test's moved clock. */
export type Clock = (() => Date) | undefined;
export const nowOf = (clock: Clock) =>
  clock ? sql`${clock().toISOString()}::timestamptz` : sql`now()`;

/**
 * Batch and collapse group the inbox the same way (D16): the batch window or the collapse key.
 * Null when the template neither batches nor collapses.
 */
export const groupKeyOf = (
  throttle: Throttle | null,
  code: string,
  collapseKey: string | null,
  at: Date,
): string | null => {
  if (throttle?.kind === 'batch' && throttle.window_seconds > 0) {
    const window = throttle.window_seconds * 1000;
    return `${code}:${new Date(Math.floor(at.getTime() / window) * window).toISOString()}`;
  }
  if (throttle?.kind === 'collapse' && collapseKey) return `${code}:${collapseKey}`;
  return null;
};

const one = async <T>(tx: Tx, query: ReturnType<typeof sql>) =>
  ((await tx.execute(query)) as unknown as T[])[0];

/** The recipient a sibling must share: the member, else the sealed address's hash. */
const recipientOf = (row: ThrottledRow) =>
  row.user_id !== null
    ? sql`n.user_id = ${row.user_id}`
    : sql`n.user_id IS NULL AND n.recipient_hash = ${row.recipient_hash}`;

/** Siblings of the row: same recipient, template and channel, not the row itself. */
const siblings = (row: ThrottledRow) =>
  sql`${recipientOf(row)} AND n.template_code = ${row.template_code}
      AND n.channel = ${row.channel}::notif_channel_t AND n.id <> ${row.id}`;

/**
 * A sibling counts as sent once the member may have it: sent, marked and in flight (a push or
 * SMS whose send runs after its marker committed, TRX-158), or ended with an unknown outcome.
 * Each gives the time it went (an in-flight send counts as now).
 */
const wentAt = (now: ReturnType<typeof sql>) => sql`
  CASE WHEN n.sent_at IS NOT NULL THEN n.sent_at
       WHEN n.status = 'queued' AND n.provider IS NOT NULL THEN ${now}
       WHEN n.status = 'failed' AND n.error = 'send_outcome_unknown' THEN coalesce(n.sent_at, n.created_at)
  END`;
const went = sql`(n.sent_at IS NOT NULL
  OR (n.status = 'queued' AND n.provider IS NOT NULL)
  OR (n.status = 'failed' AND n.error = 'send_outcome_unknown'))`;
/** A sibling still waiting to go: queued or held, never marked. */
const pending = sql`(n.status IN ('queued', 'batched', 'throttled') AND n.provider IS NULL)`;

/**
 * Takes the per-recipient lock that orders two runs on siblings (TRX-192 (7)); a transaction
 * lock, released at commit or rollback.
 *
 * Lock order in a deliver transaction, which keeps it free of deadlocks (compare migration 0036):
 *   1. the claim's row lock, `FOR UPDATE SKIP LOCKED`: it never waits, so it cannot be one side
 *      of a cycle (the recipient, and so this lock's key, is known only once a row is claimed);
 *   2. a broadcast row `FOR SHARE`, for broadcast content only: shared, it never waits on another
 *      run's, only a cancel waits on it;
 *   3. this advisory lock, the only wait between runs;
 *   4. after it, only the claimed row is written (its end, its hold, or its send marker) and an
 *      inbox row inserted; sibling reads take no lock, and the push-token writes happen in the
 *      later result transaction, after this lock is released.
 * A run holding this lock therefore never waits on another run, so no wait can close a cycle.
 * The wait is still bounded (`lock_timeout`, coordinator, P-0356): a run that holds the lock too
 * long only makes the others leave their rows for the next run. The lock is taken in a savepoint,
 * so a timeout (55P03) undoes that savepoint alone, and the earlier `lock_timeout` comes back.
 * True when held.
 */
const lockRecipient = async (tx: Tx, row: ThrottledRow, timeoutMs: number) => {
  const key = `ntd:${row.user_id ?? Buffer.from(row.recipient_hash ?? []).toString('hex')}`;
  try {
    await tx.transaction(async (inner) => {
      const [before] = (await inner.execute(
        sql`SELECT current_setting('lock_timeout') AS value`,
      )) as unknown as { value: string }[];
      await inner.execute(sql`SELECT set_config('lock_timeout', ${`${timeoutMs}ms`}, true)`);
      await inner.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`);
      await inner.execute(sql`SELECT set_config('lock_timeout', ${before?.value ?? '0'}, true)`);
    });
    return true;
  } catch (error) {
    if (codeOf(error) === LOCK_NOT_AVAILABLE) return false;
    throw error;
  }
};

const LOCK_NOT_AVAILABLE = '55P03';
/** The SQLSTATE of a driver error, which drizzle may wrap. */
const codeOf = (error: unknown): string | undefined => {
  const own = (error as { code?: unknown } | null)?.code;
  if (typeof own === 'string') return own;
  const cause = (error as { cause?: unknown } | null)?.cause;
  return cause ? codeOf(cause) : undefined;
};

/** Newest wins (batch, collapse): a sibling queued after this row takes its place. */
const newerPending = async (tx: Tx, row: ThrottledRow, extra = sql`true`) =>
  Boolean(
    await one(
      tx,
      sql`SELECT 1 FROM notifications n
           WHERE ${siblings(row)} AND ${pending} AND ${extra}
             AND (n.created_at, n.id) > (${row.created_at}::timestamptz, ${row.id}::uuid)
           LIMIT 1`,
    ),
  );

/**
 * The member's time zone, as in TRX-191 (3): their own (`profiles.timezone`), else their market's
 * (`countries.timezone_default`), else UTC (GAP-MOD11-74, PLACEHOLDER).
 */
const zoneSql = (userId: string) => sql`(
  SELECT coalesce(
           (SELECT name FROM pg_timezone_names WHERE name = p.timezone),
           (SELECT name FROM pg_timezone_names WHERE name = c.timezone_default),
           'UTC')
    FROM users u
    LEFT JOIN profiles p ON p.user_id = u.id
    LEFT JOIN countries c ON c.iso2 = u.country
   WHERE u.id = ${userId})`;

const decideDaily = async (
  tx: Tx,
  row: ThrottledRow & { user_id: string },
  throttle: Extract<Throttle, { kind: 'daily' }>,
  now: ReturnType<typeof sql>,
): Promise<Decision> => {
  // The slot: the first `local_time` at or after the row was made, in the member's zone; a row
  // made after today's slot waits for tomorrow's (coordinator, P-0356 point 4). Without a
  // local_time the slot is the row itself.
  const facts = await one<{ sent_today: boolean; slot: string | null; due: boolean }>(
    tx,
    sql`WITH z AS (SELECT ${zoneSql(row.user_id)} AS name),
             s AS (
               SELECT CASE WHEN ${throttle.local_time ?? null}::time IS NULL THEN NULL
                           ELSE (SELECT CASE WHEN t >= ${row.created_at}::timestamptz THEN t
                                             ELSE ((d + 1) + ${throttle.local_time ?? null}::time) AT TIME ZONE z.name END
                                   FROM (SELECT (${row.created_at}::timestamptz AT TIME ZONE z.name)::date AS d) dd,
                                        LATERAL (SELECT (dd.d + ${throttle.local_time ?? null}::time) AT TIME ZONE z.name AS t) tt)
                      END AS slot
                 FROM z)
        SELECT EXISTS (
                 SELECT 1 FROM notifications n
                  WHERE ${siblings(row)} AND ${went}
                    AND (${wentAt(now)} AT TIME ZONE z.name)::date = (${now} AT TIME ZONE z.name)::date
               ) AS sent_today,
               s.slot::text AS slot,
               (s.slot IS NULL OR s.slot <= ${now}) AS due
          FROM z, s`,
  );
  if (!facts) return { kind: 'send' };
  if (!facts.due && facts.slot) return { kind: 'hold', status: 'throttled', until: facts.slot };
  return facts.sent_today ? { kind: 'suppress', reason: 'daily_limit' } : { kind: 'send' };
};

/**
 * Rule 10 for one claimed row (TRX-192): send it now, end it suppressed, or hold it (`batched`,
 * `throttled`) until a time. `schedule` is the enqueuer's (TRX-192 (6)); a row with no template
 * or no throttle is instant.
 */
export const decide = async (
  tx: Tx,
  row: ThrottledRow,
  clock: Clock,
  lockTimeoutMs = RECIPIENT_LOCK_TIMEOUT_MS,
): Promise<Decision> => {
  const throttle = row.throttle;
  if (!throttle || row.template_code === null) return { kind: 'send' };
  const now = nowOf(clock);
  const member = row.user_id !== null;
  if (!member && throttle.kind !== 'once') return { kind: 'send' };
  if (throttle.kind === 'instant' || throttle.kind === 'schedule') return { kind: 'send' };
  if (!(await lockRecipient(tx, row, lockTimeoutMs))) return { kind: 'busy' };

  if (throttle.kind === 'once') {
    const byKey = throttle.by && row.dedupe_key !== null;
    const since = throttle.window_seconds
      ? sql`AND ${wentAt(now)} > ${now} - ${`${throttle.window_seconds} seconds`}::interval`
      : sql``;
    const earlier = await one(
      tx,
      sql`SELECT 1 FROM notifications n
           WHERE ${siblings(row)} AND ${went}
             ${byKey ? sql`AND n.dedupe_key = ${row.dedupe_key}` : sql``} ${since}
           LIMIT 1`,
    );
    return earlier ? { kind: 'suppress', reason: 'once' } : { kind: 'send' };
  }
  const memberRow = { ...row, user_id: row.user_id as string };

  if (throttle.kind === 'collapse') {
    if (row.collapse_key === null) return { kind: 'send' };
    return (await newerPending(tx, row, sql`n.collapse_key = ${row.collapse_key}`))
      ? { kind: 'suppress', reason: 'collapsed' }
      : { kind: 'send' };
  }

  if (throttle.kind === 'batch') {
    if (await newerPending(tx, row)) return { kind: 'suppress', reason: 'batched' };
    const last = await one<{ until: string | null }>(
      tx,
      sql`SELECT (max(${wentAt(now)}) + ${`${throttle.window_seconds} seconds`}::interval)::text AS until
            FROM notifications n
           WHERE ${siblings(row)} AND ${went}
             AND ${wentAt(now)} > ${now} - ${`${throttle.window_seconds} seconds`}::interval`,
    );
    return last?.until ? { kind: 'hold', status: 'batched', until: last.until } : { kind: 'send' };
  }

  return decideDaily(tx, memberRow, throttle, now);
};
