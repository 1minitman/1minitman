import { withWorkerTx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { defineJob, type RetentionOutput } from '../platform/job';

// MOD-15-WRK-02a (P-0766, TRX-541; GAP-MOD15-16; 1MM-DB-06 §5 row 27; coordinator rulings of 21
// Dec 2026): `waitlist.purge`, daily (cron from migration 0225). A waitlist entry is deleted, the
// row itself, since its `identifier_hash` still names the address:
//   * pending (never confirmed) more than 7 days after it was made;
//   * notified (sent the launch message) more than 30 days before, without a marketing opt-in
//     (TRX-058, 0152's description);
//   * already marked `deleted` by another path more than 7 days before (coordinator, Q1).
// A beta invite made from an entry stays: `beta_invites.waitlist_entry_id` is ON DELETE SET NULL.
// No legal-hold scope reaches a waitlist entry (it has no member and no contact submission), so
// none is checked. Counts only; each batch is one short transaction; a rerun finds nothing.

export const WAITLIST_PURGE_JOB = 'waitlist.purge';
export const WAITLIST_PURGE_BATCH = 1000;
/** Unconfirmed entries and entries already marked deleted (1MM-DB-06 §5 row 27). */
export const WAITLIST_UNCONFIRMED_DAYS = 7;
/** After the launch message, without a marketing opt-in (TRX-058). */
export const WAITLIST_AFTER_LAUNCH_DAYS = 30;

export interface WaitlistPurgeOptions {
  batchSize?: number;
  /** Tests only: these entries and no others; the suites share one database. */
  onlyIds?: readonly string[];
}

const days = (n: number) => sql`make_interval(days => ${n}::int)`;

/** The entries `e` that are due. */
export const waitlistDue = sql`(
  (e.status = 'pending' AND e.created_at < now() - ${days(WAITLIST_UNCONFIRMED_DAYS)})
  OR (e.status = 'notified' AND NOT e.marketing_opt_in
      AND e.notified_at < now() - ${days(WAITLIST_AFTER_LAUNCH_DAYS)})
  OR (e.status = 'deleted'
      AND COALESCE(e.deleted_at, e.created_at) < now() - ${days(WAITLIST_UNCONFIRMED_DAYS)}))`;

export const createWaitlistPurge = (options: WaitlistPurgeOptions = {}) =>
  defineJob({
    name: WAITLIST_PURGE_JOB,
    async handle(_payload, { database, logger, signal }): Promise<RetentionOutput> {
      const batchSize = options.batchSize ?? WAITLIST_PURGE_BATCH;
      const scope = options.onlyIds ? `{${options.onlyIds.join(',')}}` : null;
      let deleted = 0;
      for (;;) {
        if (signal?.aborted) break;
        const removed = await withWorkerTx(
          database,
          async (tx) =>
            (
              await tx.execute(sql`
                DELETE FROM waitlist_entries WHERE id IN (
                  SELECT e.id FROM waitlist_entries e
                   WHERE ${waitlistDue}
                     AND (${scope}::uuid[] IS NULL OR e.id = ANY (${scope}::uuid[]))
                   ORDER BY e.created_at, e.id
                   LIMIT ${batchSize}
                     FOR UPDATE SKIP LOCKED)
                RETURNING 1`)
            ).length,
        );
        deleted += removed;
        if (removed < batchSize) break;
      }
      logger.info('waitlist entries purged', { deleted });
      // P-1336 (GAP-MOD16-56).
      return { rows_affected: { waitlist: deleted } };
    },
  });

export const waitlistPurge = createWaitlistPurge();
