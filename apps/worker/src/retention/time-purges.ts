import { withWorkerTx, type Database } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { rowsByRuleOf, type RetentionPart } from './parts';

// The time-based parts of `retention.purge` (MOD-16-WRK-03 part B, P-0736; TRX-514; MOD-16 plan
// §4.2: "applies [TR §16.1] to logs, impressions, notifications, OTPs, tokens"; coordinator ruling
// of 21 Dec 2026). Each period is 1MM-DB-06 §5's, a statutory or policy value fixed in [TR §16.1]
// (plan §3.4), so a named constant citing its row, never a setting. Each part belongs to the
// module that owns its tables. Rows that name a member are kept while a legal hold covers that
// member (`has_legal_hold`, a hold waiting for approval included; DB-06 §7). Counts only in the log.

/** Rows removed per statement, so one run never holds a long lock. */
export const TIME_PURGE_BATCH = 2000;

// DB-06 §5 row 15: otp_challenges / login_attempts, account_lockouts / refresh_tokens.
export const OTP_DAYS = 30;
export const LOGIN_RECORD_DAYS = 90;
export const REFRESH_TOKEN_DAYS_AFTER_EXPIRY = 7;
// DB-06 §5 row 16: notifications / inbox_items (feed_impressions is partitioned: partitions.retain).
export const NOTIFICATION_DAYS = 90;
export const INBOX_DAYS = 180;
// DB-06 §5 row 19: support_tickets, support_messages, feedback, 24 months after close.
export const SUPPORT_MONTHS_AFTER_CLOSE = 24;
// Not a DB-06 §5 row: help votes, 24 months after the vote ([TR §16.1] and TRX-058 name them with
// tickets and feedback; P-1321, TRX-1095; GAP-MOD14-17).
export const HELP_VOTE_MONTHS = 24;
// DB-06 §5 row 10: meetup_shares links expire 24 h after the meet-up; rows purged at 30 days.
export const SHARE_ROW_DAYS_AFTER_EXPIRY = 30;
// Not a DB-06 §5 row: vendor probe results, "Retention 30 days" in the table's comment
// (0001_baseline_v3_4.sql) and [DD §13]'s row (P-1289, TRX-1063; GAP-MOD02-38).
export const VENDOR_HEALTH_CHECK_DAYS = 30;
// Not a DB-06 §5 row: MOD-17's security incidents, kept 7 years (MOD-17 plan §3.1; P-1324, TRX-1098;
// GAP-MOD17-14), counted from the resolution.
export const SECURITY_INCIDENT_YEARS = 7;

const days = (n: number) => sql`make_interval(days => ${n}::int)`;
const months = (n: number) => sql`make_interval(months => ${n}::int)`;
const years = (n: number) => sql`make_interval(years => ${n}::int)`;

/** Not held: no member, or a member no legal hold covers. */
const notHeld = (member: SQL) => sql`(${member} IS NULL OR NOT has_legal_hold('user', ${member}))`;

/**
 * Deletes `table` rows matching `due` (and not held), batch by batch, each batch in its own
 * transaction; answers how many went. `key` is the table's primary key column. `batchSize` (rows
 * per statement, `TIME_PURGE_BATCH` unless a test sets it) bounds every delete.
 */
export const purgeInBatches = async (
  database: Database,
  {
    table,
    key,
    due,
    signal,
    batchSize = TIME_PURGE_BATCH,
  }: { table: string; key: string; due: SQL; signal?: AbortSignal; batchSize?: number },
): Promise<number> => {
  let deleted = 0;
  for (;;) {
    if (signal?.aborted) break;
    const removed = await withWorkerTx(database, async (tx) => {
      const rows = (await tx.execute(sql`
        DELETE FROM ${sql.identifier(table)}
         WHERE ${sql.identifier(key)} IN (
           SELECT ${sql.identifier(key)} FROM ${sql.identifier(table)} t
            WHERE ${due}
            LIMIT ${batchSize})
        RETURNING 1`)) as unknown as unknown[];
      return rows.length;
    });
    deleted += removed;
    if (removed < batchSize) break;
  }
  return deleted;
};

/** MOD-03's sign-in records (DB-06 §5 row 15). A refresh token's member is its session's. */
export const authRecordsRetentionPart = (): RetentionPart => ({
  name: 'auth.records',
  owner: 'MOD-03',
  rules: ['auth_records'],
  rowsByRule: rowsByRuleOf({
    auth_records: ['otp_challenges', 'login_attempts', 'account_lockouts', 'refresh_tokens'],
  }),
  async run({ database, signal }) {
    const opts = signal ? { signal } : {};
    return {
      otp_challenges: await purgeInBatches(database, {
        table: 'otp_challenges',
        key: 'id',
        due: sql`t.created_at < now() - ${days(OTP_DAYS)} AND ${notHeld(sql`t.user_id`)}`,
        ...opts,
      }),
      login_attempts: await purgeInBatches(database, {
        table: 'login_attempts',
        key: 'id',
        due: sql`t.created_at < now() - ${days(LOGIN_RECORD_DAYS)} AND ${notHeld(sql`t.user_id`)}`,
        ...opts,
      }),
      account_lockouts: await purgeInBatches(database, {
        table: 'account_lockouts',
        key: 'id',
        due: sql`COALESCE(t.cleared_at, t.locked_until) < now() - ${days(LOGIN_RECORD_DAYS)}
                 AND ${notHeld(sql`t.user_id`)}`,
        ...opts,
      }),
      refresh_tokens: await purgeInBatches(database, {
        table: 'refresh_tokens',
        key: 'id',
        due: sql`t.expires_at < now() - ${days(REFRESH_TOKEN_DAYS_AFTER_EXPIRY)}
                 AND ${notHeld(sql`(SELECT s.user_id FROM sessions s WHERE s.id = t.session_id)`)}`,
        ...opts,
      }),
    };
  },
});

/** MOD-11's notification history (DB-06 §5 row 16). */
export const notificationHistoryRetentionPart = (): RetentionPart => ({
  name: 'notifications.history',
  owner: 'MOD-11',
  rules: ['feed_notifications'],
  rowsByRule: rowsByRuleOf({ feed_notifications: ['notifications', 'inbox_items'] }),
  async run({ database, signal }) {
    const opts = signal ? { signal } : {};
    return {
      notifications: await purgeInBatches(database, {
        table: 'notifications',
        key: 'id',
        due: sql`t.created_at < now() - ${days(NOTIFICATION_DAYS)} AND ${notHeld(sql`t.user_id`)}`,
        ...opts,
      }),
      inbox_items: await purgeInBatches(database, {
        table: 'inbox_items',
        key: 'id',
        due: sql`t.created_at < now() - ${days(INBOX_DAYS)} AND ${notHeld(sql`t.user_id`)}`,
        ...opts,
      }),
    };
  },
});

/**
 * MOD-14's closed support (DB-06 §5 row 19), registered with MOD-14 as owner (coordinator, 21 Dec
 * 2026): a ticket solved or closed 24 months ago goes with its messages (ON DELETE CASCADE);
 * feedback, which has no close, goes 24 months after it was given. Message attachments
 * (`attachment_media_ids`, no foreign key) are not built (GAP-MOD14-07); when they are, their media
 * must go with the ticket (review of #722). Help votes go 24 months after the vote (P-1321,
 * TRX-1095; GAP-MOD14-17): a member's vote is kept while a legal hold covers the member; a
 * visitor's vote (no member, only `anon_device_hash`) names nobody a hold can cover, so the period
 * alone decides. The articles' `helpful_yes` / `helpful_no` counters are not changed.
 */
export const supportRetentionPart = (): RetentionPart => ({
  name: 'support.closed',
  owner: 'MOD-14',
  rules: ['support', 'help_article_votes'],
  // P-1333: tickets (their messages go by cascade, uncounted) and feedback to `support`; votes to
  // `help_article_votes`.
  rowsByRule: rowsByRuleOf({
    support: ['tickets', 'feedback'],
    help_article_votes: ['help_votes'],
  }),
  async run({ database, signal }) {
    const opts = signal ? { signal } : {};
    return {
      tickets: await purgeInBatches(database, {
        table: 'support_tickets',
        key: 'id',
        due: sql`t.status IN ('solved', 'closed')
                 AND COALESCE(t.solved_at, t.updated_at) < now() - ${months(SUPPORT_MONTHS_AFTER_CLOSE)}
                 AND ${notHeld(sql`t.user_id`)}`,
        ...opts,
      }),
      feedback: await purgeInBatches(database, {
        table: 'feedback',
        key: 'id',
        due: sql`t.created_at < now() - ${months(SUPPORT_MONTHS_AFTER_CLOSE)} AND ${notHeld(sql`t.user_id`)}`,
        ...opts,
      }),
      help_votes: await purgeInBatches(database, {
        table: 'help_article_votes',
        key: 'id',
        due: sql`t.created_at < now() - ${months(HELP_VOTE_MONTHS)} AND ${notHeld(sql`t.user_id`)}`,
        ...opts,
      }),
    };
  },
});

/** MOD-13's expired meet-up share links (DB-06 §5 row 10): rows go 30 days after they expire. */
export const meetupSharesRetentionPart = (): RetentionPart => ({
  name: 'meetups.shares',
  owner: 'MOD-13',
  rules: ['meetup_shares'],
  rowsByRule: rowsByRuleOf({ meetup_shares: ['share_links'] }),
  async run({ database, signal }) {
    return {
      share_links: await purgeInBatches(database, {
        table: 'meetup_shares',
        key: 'id',
        due: sql`t.expires_at < now() - ${days(SHARE_ROW_DAYS_AFTER_EXPIRY)} AND ${notHeld(sql`t.user_id`)}`,
        ...(signal ? { signal } : {}),
      }),
    };
  },
});

/**
 * MOD-02's vendor probe results (P-1289, TRX-1063; GAP-MOD02-38): `vendor.health` writes one row
 * per probe every minute and nothing else deletes them, so rows go 30 days after `checked_at`. The
 * table names no member (PII: none), so no legal hold applies. `batchSize` is for tests only.
 */
export const vendorHealthChecksRetentionPart = ({
  batchSize,
}: { batchSize?: number } = {}): RetentionPart => ({
  name: 'vendor_health.checks',
  owner: 'MOD-02',
  rules: ['vendor_health_checks'],
  rowsByRule: rowsByRuleOf({ vendor_health_checks: ['checks'] }),
  async run({ database, signal }) {
    return {
      checks: await purgeInBatches(database, {
        table: 'vendor_health_checks',
        key: 'id',
        due: sql`t.checked_at < now() - ${days(VENDOR_HEALTH_CHECK_DAYS)}`,
        ...(signal ? { signal } : {}),
        ...(batchSize ? { batchSize } : {}),
      }),
    };
  },
});

/**
 * MOD-17's security incidents (P-1324, TRX-1098; GAP-MOD17-14): an incident resolved, or in
 * post-mortem, more than 7 years ago (`resolved_at`, which both statuses carry) is deleted. An
 * open or contained one is never due, however old. One a legal hold names (scope kind
 * `security_incident`, migration 0356; a hold waiting for approval included) stays. Every key to
 * the table is ON DELETE SET NULL, so a detection, an admin's lock or a trusted device that named
 * it loses only the link. `batchSize` is for tests only.
 */
export const securityIncidentsRetentionPart = ({
  batchSize,
}: { batchSize?: number } = {}): RetentionPart => ({
  name: 'security.incidents',
  owner: 'MOD-17',
  rules: ['security_incidents'],
  rowsByRule: rowsByRuleOf({ security_incidents: ['incidents'] }),
  async run({ database, signal }) {
    return {
      incidents: await purgeInBatches(database, {
        table: 'security_incidents',
        key: 'id',
        due: sql`t.status IN ('resolved', 'post_mortem')
                 AND t.resolved_at < now() - ${years(SECURITY_INCIDENT_YEARS)}
                 AND NOT has_legal_hold('security_incident', t.id)`,
        ...(signal ? { signal } : {}),
        ...(batchSize ? { batchSize } : {}),
      }),
    };
  },
});
