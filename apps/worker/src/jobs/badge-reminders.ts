import { enqueueNotification, withWorkerTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { defineJob } from '../platform/job';

/** The admin-managed delays (migration 0007, TRX-051; MOD-06 rule 3), with their key bounds. */
export const REVIEW_REMINDER_KEY = 'badge.review_reminder_hours';
export const NEEDS_FIX_REMINDER_KEY = 'badge.needs_fix_reminder_hours';
const BOUNDS: Record<string, [number, number]> = {
  [REVIEW_REMINDER_KEY]: [1, 72],
  [NEEDS_FIX_REMINDER_KEY]: [1, 168],
};

/** N13 "Review needs a fix", whose catalogue row says "once + 24 h reminder" [DD §1]. */
export const NEEDS_FIX_TEMPLATE = 'N13';
/**
 * GAP-MOD06-24 (PLACEHOLDER): the "still reviewing" template is requested (TRX-059) but MOD-11 has
 * not seeded it. Until it has a code the review reminder is not sent and `reminder_sent_at` stays
 * empty; due applications are only counted. When the template is seeded, its enqueue is added here
 * with the literal code (TRX-176's argument check reads it), so the due applications are reminded.
 */

/** Applications considered per kind and run (the job runs every 15 minutes). */
export const BADGE_REMINDER_BATCH = 200;

export interface BadgeRemindersOutcome {
  needsFixSent: number;
  /** Due for the review reminder, but its template is not seeded (GAP-MOD06-24). */
  reviewAwaitingTemplate: number;
}

/** A whole number of hours within the key's bounds, or the job fails (never a guess). */
export const parseReminderHours = (key: string, value: unknown): number => {
  const [min, max] = BOUNDS[key] ?? [1, 168];
  if (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max) {
    return value;
  }
  throw new Error(`${key} must be a whole number of hours from ${min} to ${max}`);
};

const hoursOf = async (database: Database, key: string): Promise<number> => {
  const rows = await database.sql<{ value: unknown }[]>`
    SELECT value FROM remote_config WHERE key = ${key}`;
  if (rows.length === 0) throw new Error(`${key} is missing`);
  return parseReminderHours(key, rows[0]!.value);
};

/**
 * One needs-fix reminder: `reminder_sent_at` is set only while it is still empty and the
 * application still waits for its fix, and N13 is queued in the same transaction (the outbox), with
 * the step to fix as the deep link's payload. False when another run or worker sent it first, or
 * the member fixed it meanwhile: nothing is queued then.
 */
export const remindNeedsFix = async (database: Database, id: string): Promise<boolean> =>
  withWorkerTx(database, async (tx) => {
    const [row] = await tx.execute<{ user_id: string; fix_step: string; decided_at: string }>(sql`
      UPDATE badge_applications SET reminder_sent_at = now(), updated_at = now()
       WHERE id = ${id}::uuid AND reminder_sent_at IS NULL AND status = 'needs_fix'
       RETURNING user_id::text AS user_id, fix_step::text AS fix_step,
                 decided_at::text AS decided_at`);
    if (!row) return false;
    await enqueueNotification(tx, {
      templateCode: NEEDS_FIX_TEMPLATE,
      recipient: { kind: 'member', userId: row.user_id },
      params: { fix_step: row.fix_step },
      dedupeKey: `badge_fix_reminder:${id}:${row.decided_at}`,
    });
    return true;
  });

/**
 * `badge.reminders` (MOD-06-WRK-02, P-0419; plan §4.2; TRX-231), every 15 minutes:
 * - needs-fix: `badge.needs_fix_reminder_hours` after the decision asked for a fix, N13 again with
 *   the step to fix (N13's "+ 24 h reminder");
 * - review: `badge.review_reminder_hours` after submit while still in review, the "still
 *   reviewing" message: counted only while GAP-MOD06-24 is open.
 *
 * A new fix request clears `reminder_sent_at` (the review decision, rule 14), so each round of
 * fixes gets its reminder; the dedupe key holds the round's decision time, so one round never gets
 * two.
 */
export const sendBadgeReminders = async (
  database: Database,
  {
    signal,
    onlyUsers,
  }: {
    signal?: AbortSignal;
    /** Tests only: consider these members' applications and no others. */
    onlyUsers?: readonly string[];
  } = {},
): Promise<BadgeRemindersOutcome> => {
  const scope = onlyUsers ? [...onlyUsers] : null;
  const scoped = scope ? database.sql`AND user_id = ANY(${scope}::uuid[])` : database.sql``;
  const outcome: BadgeRemindersOutcome = { needsFixSent: 0, reviewAwaitingTemplate: 0 };
  const fixHours = await hoursOf(database, NEEDS_FIX_REMINDER_KEY);
  const reviewHours = await hoursOf(database, REVIEW_REMINDER_KEY);

  const fixDue = await database.sql<{ id: string }[]>`
    SELECT id::text AS id FROM badge_applications
     WHERE status = 'needs_fix' AND reminder_sent_at IS NULL
       AND decided_at <= now() - make_interval(hours => ${fixHours}::int) ${scoped}
     ORDER BY decided_at, id LIMIT ${BADGE_REMINDER_BATCH}`;
  for (const { id } of fixDue) {
    if (signal?.aborted) return outcome;
    if (await remindNeedsFix(database, id)) outcome.needsFixSent += 1;
  }

  const [review] = await database.sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM badge_applications
     WHERE status IN ('submitted', 'in_review') AND reminder_sent_at IS NULL
       AND submitted_at <= now() - make_interval(hours => ${reviewHours}::int) ${scoped}`;
  outcome.reviewAwaitingTemplate = review?.n ?? 0;
  return outcome;
};

export const badgeReminders = defineJob({
  name: 'badge.reminders',
  async handle(_payload, { database, logger, signal }) {
    const outcome = await sendBadgeReminders(database, signal ? { signal } : {});
    logger.info('badge.reminders finished', { ...outcome });
  },
});
