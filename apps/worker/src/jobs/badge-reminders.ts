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
 * not seeded it. Until it has a code, the review reminder sends nothing and `reminder_sent_at`
 * stays empty, so the reminder goes out once the code is set here.
 */
export const STILL_REVIEWING_TEMPLATE: string | null = null;

/** Applications considered per kind and run (the job runs every 15 minutes). */
export const BADGE_REMINDER_BATCH = 200;

export interface BadgeRemindersOutcome {
  needsFixSent: number;
  reviewSent: number;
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

type Reminded = {
  user_id: string;
  fix_step: string | null;
  decided_at: string | null;
  submitted_at: string | null;
};

const remind = async (
  database: Database,
  id: string,
  template: string,
  statuses: readonly string[],
  dedupeKey: (row: Reminded) => string,
): Promise<boolean> =>
  withWorkerTx(database, async (tx) => {
    const [row] = await tx.execute<Reminded>(sql`
      UPDATE badge_applications SET reminder_sent_at = now(), updated_at = now()
       WHERE id = ${id}::uuid AND reminder_sent_at IS NULL
         AND status::text IN (${sql.join(
           statuses.map((s) => sql`${s}`),
           sql`, `,
         )})
       RETURNING user_id::text AS user_id, fix_step::text AS fix_step,
                 decided_at::text AS decided_at, submitted_at::text AS submitted_at`);
    if (!row) return false;
    await enqueueNotification(tx, {
      templateCode: template,
      recipient: { kind: 'member', userId: row.user_id },
      ...(row.fix_step ? { params: { fix_step: row.fix_step } } : {}),
      dedupeKey: dedupeKey(row),
    });
    return true;
  });

/**
 * `badge.reminders` (MOD-06-WRK-02, P-0419; plan §4.2; TRX-231), every 15 minutes:
 * - needs-fix: `badge.needs_fix_reminder_hours` after the decision asked for a fix, N13 again with
 *   the step to fix (N13's "+ 24 h reminder");
 * - review: `badge.review_reminder_hours` after submit while still in review, the "still
 *   reviewing" message, held back while GAP-MOD06-24 is open.
 *
 * Each reminder sets `reminder_sent_at` in the transaction that queues it (the outbox), and only
 * while it is still empty, so a second run or worker sends nothing again. A new fix request clears
 * it (the review decision, rule 14), so each round of fixes gets its reminder; the dedupe key holds
 * the round's decision time, so one round never gets two.
 */
export const sendBadgeReminders = async (
  database: Database,
  {
    signal,
    onlyUsers,
    stillReviewingTemplate = STILL_REVIEWING_TEMPLATE,
  }: {
    signal?: AbortSignal;
    /** Tests only: consider these members' applications and no others. */
    onlyUsers?: readonly string[];
    /** Tests only: the review reminder once its template exists. */
    stillReviewingTemplate?: string | null;
  } = {},
): Promise<BadgeRemindersOutcome> => {
  const scope = onlyUsers ? [...onlyUsers] : null;
  const scoped = scope ? database.sql`AND user_id = ANY(${scope}::uuid[])` : database.sql``;
  const outcome: BadgeRemindersOutcome = {
    needsFixSent: 0,
    reviewSent: 0,
    reviewAwaitingTemplate: 0,
  };
  const fixHours = await hoursOf(database, NEEDS_FIX_REMINDER_KEY);
  const reviewHours = await hoursOf(database, REVIEW_REMINDER_KEY);

  const fixDue = await database.sql<{ id: string }[]>`
    SELECT id::text AS id FROM badge_applications
     WHERE status = 'needs_fix' AND reminder_sent_at IS NULL
       AND decided_at <= now() - make_interval(hours => ${fixHours}::int) ${scoped}
     ORDER BY decided_at, id LIMIT ${BADGE_REMINDER_BATCH}`;
  for (const { id } of fixDue) {
    if (signal?.aborted) return outcome;
    const sent = await remind(
      database,
      id,
      NEEDS_FIX_TEMPLATE,
      ['needs_fix'],
      (row) => `badge_fix_reminder:${id}:${row.decided_at}`,
    );
    if (sent) outcome.needsFixSent += 1;
  }

  const reviewDue = await database.sql<{ id: string }[]>`
    SELECT id::text AS id FROM badge_applications
     WHERE status IN ('submitted', 'in_review') AND reminder_sent_at IS NULL
       AND submitted_at <= now() - make_interval(hours => ${reviewHours}::int) ${scoped}
     ORDER BY submitted_at, id LIMIT ${BADGE_REMINDER_BATCH}`;
  if (stillReviewingTemplate === null) {
    outcome.reviewAwaitingTemplate = reviewDue.length;
    return outcome;
  }
  for (const { id } of reviewDue) {
    if (signal?.aborted) return outcome;
    const sent = await remind(
      database,
      id,
      stillReviewingTemplate,
      ['submitted', 'in_review'],
      (row) => `badge_review_reminder:${id}:${row.submitted_at}`,
    );
    if (sent) outcome.reviewSent += 1;
  }
  return outcome;
};

export const badgeReminders = defineJob({
  name: 'badge.reminders',
  async handle(_payload, { database, logger, signal }) {
    const outcome = await sendBadgeReminders(database, signal ? { signal } : {});
    logger.info('badge.reminders finished', { ...outcome });
  },
});
