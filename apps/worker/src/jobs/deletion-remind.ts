import { enqueueNotification, withWorkerTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { defineJob } from '../platform/job';

/** Deletions handled per run; the next run takes the rest. */
export const DELETION_REMIND_BATCH = 100;

/** The reminder goes out once a deletion is at most this many days away (day 7 of 14). */
export const DELETION_REMIND_DAYS = 7;

/**
 * One reminder in one transaction: N20 with the deletion date, and `reminder_sent_at`, so a
 * second run sends nothing. The row is claimed under FOR UPDATE SKIP LOCKED and re-checked, so a
 * Keep (cancel) in between wins. Answers whether a reminder was queued.
 */
const remindOne = (database: Database, id: string) =>
  withWorkerTx(database, async (tx) => {
    const [row] = (await tx.execute(sql`
      SELECT user_id::text AS user_id, scheduled_for FROM account_deletions
       WHERE id = ${id}::uuid AND status = 'scheduled' AND reminder_sent_at IS NULL
         FOR UPDATE SKIP LOCKED`)) as unknown as {
      user_id: string;
      scheduled_for: string | Date;
    }[];
    if (!row) return false;
    const scheduledFor = new Date(row.scheduled_for);
    // N20 "Deletion requested" (+ day 7): the same template and argument as the API's day-0 notice
    // (member-deletion-store.ts), with its own deduplication key. Literal code and params, so the
    // TRX-176 scan reads the call.
    await enqueueNotification(tx, {
      templateCode: 'N20',
      recipient: { kind: 'member', userId: row.user_id },
      params: { date: scheduledFor.toISOString() },
      dedupeKey: `n20:${row.user_id}:${scheduledFor.getTime()}:day7`,
    });
    await tx.execute(
      sql`UPDATE account_deletions SET reminder_sent_at = now() WHERE id = ${id}::uuid`,
    );
    return true;
  });

/** Every scheduled deletion of a member's own request now within the reminder window. */
export const runDeletionRemind = async (
  database: Database,
  { signal, onlyIds }: { signal?: AbortSignal; onlyIds?: readonly string[] } = {},
): Promise<number> => {
  const scope = onlyIds ? `{${onlyIds.join(',')}}` : null;
  // Only the member's own requests (and those opened from a privacy request): a console erasure
  // sends no notice (GAP-MOD16-36), and a deletion already due is left to erasure.run.
  const due = (await database.db.execute(sql`
    SELECT id::text AS id FROM account_deletions
     WHERE status = 'scheduled' AND reminder_sent_at IS NULL
       AND source IN ('member', 'privacy_request')
       AND scheduled_for > now()
       AND scheduled_for <= now() + make_interval(days => ${DELETION_REMIND_DAYS}::int)
       AND (${scope}::uuid[] IS NULL OR id = ANY (${scope}::uuid[]))
     ORDER BY scheduled_for, id
     LIMIT ${DELETION_REMIND_BATCH}`)) as unknown as { id: string }[];
  let sent = 0;
  for (const { id } of due) {
    if (signal?.aborted) break;
    if (await remindOne(database, id)) sent += 1;
  }
  return sent;
};

/**
 * `deletion.remind` (MOD-16-WRK-02, P-0692; TRX-469; MOD-16 §4.2: "Day-7 reminder N20; sets
 * `reminder_sent_at`"). Daily (migration 0208). Counts only in the log.
 */
export const deletionRemind = defineJob({
  name: 'deletion.remind',
  async handle(_payload, { database, logger, signal }) {
    const sent = await runDeletionRemind(database, signal ? { signal } : {});
    if (sent > 0) logger.info('deletion reminders queued', { sent });
  },
});
