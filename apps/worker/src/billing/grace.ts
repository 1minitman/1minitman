import { enqueueNotification, withWorkerTx, type Database, type Tx } from '@1minitman/db';
import { formatMediumDate } from '@1minitman/i18n';
import { sql } from 'drizzle-orm';
import type { FailureNotifier } from '../platform/failure-notifier';
import type { Logger } from '../platform/logger';
import { planName } from './member-copy';
import { unconfirmedGrace } from './renewal-unconfirmed';

// `billing.grace` (MOD-10-WRK-01, P-0521; plan §4.2, §4.3 rule 9; TRX-309). A renewal that failed
// leaves the subscription in `grace` until `grace_ends_at` (`billing.grace_days` of full access,
// written by `billing.sync` or the Flutterwave routes). Hourly, this job:
// - sends N15 on days 1, 4 and 6 of grace (day 1 is the first 24 hours), once each;
// - at the end of grace ends access: a store subscription goes to `on_hold` (the store may still
//   recover it, and its webhook or a restore moves it on), a Flutterwave one to `lapsed`; the live
//   subscription and trial grants are revoked through `revoke_entitlement` (0115), which
//   recomputes the role; N17 is sent once; after the commit the cache is cleared and
//   `entitlements.changed` published, and the lapse port runs. The BL6 hide itself (rules 10, 11)
//   happens inside the revoke: migration 0232 (P-0820) runs it in refresh_member_role() on any plan
//   drop, which also covers store expiries, refunds and reconciles (GAP-MOD10-66 closed).
// The grace grant already ends at `grace_ends_at` (P-0508's `endOfAccess`), so access has ended in
// the resolver whatever this job does: it makes the stored state and the role match, and needs no
// provider re-query (rule 3). An erased member's access is ended, but nothing is sent to them.
// P-1313 (TRX-1087): a web plan that went into grace as `renewal_unconfirmed` (Flutterwave could not
// be asked) is held at the end of grace until `billing.renewal_watch` has had Flutterwave's answer:
// no lapse, no stop at Flutterwave, no N17, and one alert (`renewal_unconfirmed:<row>`). Its grace
// grant has ended all the same, so the member is on Free meanwhile; a late charge recovers it.

/** Subscriptions considered per pass and run. */
export let GRACE_BATCH = 200;
/** Tests only: a small page proves the paging. */
export const setGraceBatchForTest = (n: number) => {
  GRACE_BATCH = n;
};

/** The days of grace on which N15 goes out [TR §4.6], [DD §1] ("day 1, 4, 6"). */
export const REMINDER_DAYS = [1, 4, 6] as const;

const DAY_MS = 86_400_000;
const STORES = new Set(['app_store', 'google_play']);

export interface GraceDeps {
  /**
   * P-1292 (ruling 9): told once when a web plan whose renewal never came (Flutterwave still showed
   * it active) ends its grace; P-1313: and once when one Flutterwave could not be asked about is
   * held at the end of grace. Absent, nothing is raised.
   */
  notifier?: FailureNotifier;
  database: Database;
  logger: Logger;
  /** After the lapse's commit: clears `ent:{member}` and publishes `entitlements.changed`. */
  notify(memberId: string): Promise<void>;
  /**
   * After the lapse's commit. Unwired: BL6's choices and defaults (rules 10, 11) are applied in the
   * database on the plan drop itself (migration 0232, P-0820), for every way a plan ends.
   */
  afterLapse(memberId: string, at: Date): Promise<void>;
  now?: () => Date;
}

export interface GraceOutcome {
  reminded: number;
  lapsed: number;
  onHold: number;
  /** P-1313: `renewal_unconfirmed` rows past the end of grace, held until Flutterwave answers. */
  held: number;
}

/** `billing.grace_days`: a whole number from 1 to 30, or the job fails (never a guess). */
export const parseGraceDays = (value: unknown): number => {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 30) {
    return value;
  }
  throw new Error('billing.grace_days must be a whole number of days from 1 to 30');
};

/** The grace day `now` falls on (1 = the first 24 hours), from the end of grace and its length. */
export const graceDayOf = (graceEndsAt: Date, graceDays: number, now: Date): number =>
  Math.floor((now.getTime() - (graceEndsAt.getTime() - graceDays * DAY_MS)) / DAY_MS) + 1;

/** The reminder day due now: the latest of days 1, 4 and 6 reached, or null before day 1. */
export const reminderDayOf = (day: number): number | null =>
  [...REMINDER_DAYS].reverse().find((d) => d <= day) ?? null;

const graceDays = async (database: Database): Promise<number> => {
  const rows = await database.sql<{ value: unknown }[]>`
    SELECT value FROM remote_config WHERE key = 'billing.grace_days'`;
  if (rows.length === 0) throw new Error('billing.grace_days is missing');
  return parseGraceDays(rows[0]!.value);
};

type GraceRow = {
  id: string;
  user_id: string;
  plan: string;
  provider: string;
  grace_ends_at: string;
  alive: boolean;
  /** `users.locale` and `profiles.timezone` (default `Africa/Lagos`), for the notice's words. */
  locale: string;
  tz: string;
};

/**
 * One N15, keyed on the subscription, its grace and the day: a second run sends nothing. The plan
 * is named in the member's locale, and both days are medium dates in their locale and zone
 * (1MM-STD-17 §6; P-1083).
 */
const remind = async (tx: Tx, row: GraceRow, day: number, days: number): Promise<boolean> => {
  const ends = new Date(row.grace_ends_at);
  const result = await enqueueNotification(tx, {
    templateCode: 'N15',
    recipient: { kind: 'member', userId: row.user_id },
    params: {
      plan: planName(row.plan, row.locale),
      days,
      date: formatMediumDate(new Date(ends.getTime() - days * DAY_MS), row.locale, row.tz),
      until: formatMediumDate(ends, row.locale, row.tz),
    },
    dedupeKey: `n15:${row.id}:${ends.toISOString()}:${day}`,
  });
  return result.ids.length > 0;
};

/** The end of one subscription's grace, in its own transaction; null when another run took it. */
const lapseOne = async (
  database: Database,
  id: string,
  now: Date,
): Promise<{ memberId: string; state: 'lapsed' | 'on_hold'; silent: boolean } | null> =>
  withWorkerTx(database, async (tx) => {
    const [row] = await tx.execute<GraceRow>(sql`
      SELECT s.id::text AS id, s.user_id::text AS user_id, s.plan_code::text AS plan,
             s.provider::text AS provider, s.grace_ends_at::text AS grace_ends_at,
             (u.deleted_at IS NULL AND u.status <> 'deleted') AS alive,
             u.locale::text AS locale, coalesce(p.timezone, 'Africa/Lagos') AS tz
        FROM subscriptions s JOIN users u ON u.id = s.user_id
        LEFT JOIN profiles p ON p.user_id = s.user_id
       WHERE s.id = ${id}::uuid AND s.status = 'grace' AND s.grace_ends_at <= ${now.toISOString()}::timestamptz
       FOR UPDATE OF s SKIP LOCKED`);
    if (!row) return null;
    const state = STORES.has(row.provider) ? ('on_hold' as const) : ('lapsed' as const);
    await tx.execute(sql`
      UPDATE subscriptions
         SET status = ${state}::subscription_status_t,
             lapsed_at = CASE WHEN ${state} = 'lapsed' THEN COALESCE(lapsed_at, ${now.toISOString()}::timestamptz) ELSE lapsed_at END,
             latest_event_at = ${now.toISOString()}::timestamptz, updated_at = ${now.toISOString()}::timestamptz
       WHERE id = ${id}::uuid`);
    await tx.execute(sql`
      INSERT INTO subscription_events (subscription_id, event, from_plan, to_plan, occurred_at, details)
      VALUES (${id}::uuid, ${state}::subscription_event_t, ${row.plan}::plan_t, NULL, ${now.toISOString()}::timestamptz,
              ${JSON.stringify({ source: 'billing.grace', grace_ends_at: row.grace_ends_at })}::jsonb)`);
    const live = await tx.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM entitlement_grants
       WHERE source_id = ${id}::uuid AND source IN ('subscription', 'trial') AND revoked_at IS NULL`);
    for (const grant of live) {
      await tx.execute(sql`SELECT revoke_entitlement(${grant.id}::uuid, 'grace_ended'::text)`);
    }
    // P-1292 (TRX-1066; ruling 9): a web plan we end is stopped at Flutterwave too, through
    // billing.sync's stop hand-off (`stop:<id>`, once per id), so Flutterwave cannot charge later for
    // a plan we ended. One it already cancelled (three failed charges) counts as stopped.
    let silent = false;
    if (row.provider === 'flutterwave') {
      const [web] = await tx.execute<{
        provider_subscription_id: string | null;
        silent: boolean;
      }>(sql`
        SELECT s.provider_subscription_id,
               coalesce((SELECT e.details ->> 'reason' IN ('renewal_silent', 'renewal_unconfirmed')
                           FROM subscription_events e
                          WHERE e.subscription_id = s.id AND e.event = 'grace_started'
                          ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1), false) AS silent
          FROM subscriptions s WHERE s.id = ${id}::uuid`);
      silent = web?.silent ?? false;
      const providerId = web?.provider_subscription_id ?? null;
      if (providerId && /^[0-9]+$/.test(providerId)) {
        await tx.execute(sql`
          INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
          VALUES ('flutterwave', ${`stop:${providerId}`}, 'subscription.stop', true,
                  ${JSON.stringify({ source: 'stop', data: { provider_subscription_id: providerId, member_id: row.user_id, customer_email: null } })}::jsonb)
          ON CONFLICT (provider, event_id) DO NOTHING`);
      }
    }
    if (row.alive) {
      await enqueueNotification(tx, {
        templateCode: 'N17',
        recipient: { kind: 'member', userId: row.user_id },
        params: { plan: planName(row.plan, row.locale) },
        dedupeKey: `n17:${id}:${new Date(row.grace_ends_at).toISOString()}`,
      });
    }
    return { memberId: row.user_id, state, silent };
  });

/** One run: reminders first, then the ends of grace. */
export const runBillingGrace = async (
  deps: GraceDeps,
  {
    signal,
    onlyUsers,
  }: {
    signal?: AbortSignal;
    /** Tests only: consider these members' subscriptions and no others. */
    onlyUsers?: readonly string[];
  } = {},
): Promise<GraceOutcome> => {
  const { database } = deps;
  const now = (deps.now ?? (() => new Date()))();
  const scoped = onlyUsers
    ? database.sql`AND s.user_id = ANY(${[...onlyUsers]}::uuid[])`
    : database.sql``;
  const outcome: GraceOutcome = { reminded: 0, lapsed: 0, onHold: 0, held: 0 };
  /** One `billing.renewal_watch` alert, keyed on the row (ruling 9; P-1313). */
  const alert = async (jobId: string) => {
    if (!deps.notifier) return;
    await deps.notifier
      .jobFailed({ job: 'billing.renewal_watch', jobId, reason: 'item_stuck' })
      .catch((error: unknown) =>
        deps.logger.warn('billing.grace could not raise a renewal alert', {
          alert: jobId.slice(0, jobId.indexOf(':')),
          error: error instanceof Error ? error.name : 'error',
        }),
      );
  };
  const days = await graceDays(database);

  // Every subscription in grace is considered, page by page on (grace_ends_at, id), so the batch
  // size never skips a reminder (review of #510).
  let afterAt: string | null = null;
  let afterId: string | null = null;
  for (;;) {
    const page: GraceRow[] = await database.sql<GraceRow[]>`
      SELECT s.id::text AS id, s.user_id::text AS user_id, s.plan_code::text AS plan,
             s.provider::text AS provider, s.grace_ends_at::text AS grace_ends_at, true AS alive,
             u.locale::text AS locale, coalesce(p.timezone, 'Africa/Lagos') AS tz
        FROM subscriptions s JOIN users u ON u.id = s.user_id
        LEFT JOIN profiles p ON p.user_id = s.user_id
       WHERE s.status = 'grace' AND s.grace_ends_at > ${now.toISOString()}::timestamptz
         AND u.deleted_at IS NULL AND u.status <> 'deleted' ${scoped}
         AND (${afterAt}::timestamptz IS NULL
              OR (s.grace_ends_at, s.id) > (${afterAt}::timestamptz, ${afterId}::uuid))
       ORDER BY s.grace_ends_at, s.id LIMIT ${GRACE_BATCH}`;
    for (const row of page) {
      if (signal?.aborted) return outcome;
      const day = reminderDayOf(graceDayOf(new Date(row.grace_ends_at), days, now));
      if (day === null) continue;
      if (await withWorkerTx(database, (tx) => remind(tx, row, day, days))) outcome.reminded += 1;
    }
    if (page.length < GRACE_BATCH) break;
    const last: GraceRow = page.at(-1)!;
    afterAt = last.grace_ends_at;
    afterId = last.id;
  }

  // Each lapse moves its row out of grace, so the same query is read until a page makes no
  // progress (rows another run holds are skipped and stay for it). Unconfirmed rows are held
  // (P-1313), so they are left out here and never fill a page.
  for (;;) {
    const ended = await database.sql<{ id: string }[]>`
      SELECT s.id::text AS id FROM subscriptions s
       WHERE s.status = 'grace' AND s.grace_ends_at <= ${now.toISOString()}::timestamptz
         AND NOT ${unconfirmedGrace(database.sql)} ${scoped}
       ORDER BY s.grace_ends_at, s.id LIMIT ${GRACE_BATCH}`;
    let progressed = 0;
    for (const { id } of ended) {
      if (signal?.aborted) return outcome;
      const done = await lapseOne(database, id, now);
      if (!done) continue;
      progressed += 1;
      if (done.state === 'lapsed') outcome.lapsed += 1;
      else outcome.onHold += 1;
      // Ruling 9: Flutterwave said the plan was active, and we ended it: one alert, keyed on the row.
      if (done.silent) await alert(`renewal_silent:${id}`);
      await deps.notify(done.memberId).catch(() => undefined);
      await deps.afterLapse(done.memberId, now).catch((error: unknown) =>
        deps.logger.warn('billing.grace lapse port failed', {
          error: error instanceof Error ? error.name : 'error',
        }),
      );
    }
    if (ended.length < GRACE_BATCH || progressed === 0) break;
  }

  // P-1313: the held rows, one alert each (the alert's key makes a later hour's call a no-op).
  afterAt = null;
  afterId = null;
  for (;;) {
    const held: { id: string; grace_ends_at: string }[] = await database.sql<
      { id: string; grace_ends_at: string }[]
    >`
      SELECT s.id::text AS id, s.grace_ends_at::text AS grace_ends_at FROM subscriptions s
       WHERE s.status = 'grace' AND s.grace_ends_at <= ${now.toISOString()}::timestamptz
         AND ${unconfirmedGrace(database.sql)} ${scoped}
         AND (${afterAt}::timestamptz IS NULL
              OR (s.grace_ends_at, s.id) > (${afterAt}::timestamptz, ${afterId}::uuid))
       ORDER BY s.grace_ends_at, s.id LIMIT ${GRACE_BATCH}`;
    for (const { id } of held) {
      if (signal?.aborted) return outcome;
      outcome.held += 1;
      await alert(`renewal_unconfirmed:${id}`);
    }
    if (held.length < GRACE_BATCH) break;
    afterAt = held.at(-1)!.grace_ends_at;
    afterId = held.at(-1)!.id;
  }
  return outcome;
};
