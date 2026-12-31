import { withWorkerTx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { defineJob, type RetentionOutput } from '../platform/job';

const TABLE = 'api_request_ip_rollups';

/** Rows removed per statement, so one run never holds a long lock. */
export const IP_ROLLUPS_PURGE_BATCH = 2000;

type Outcome = 'dropped' | 'kept' | 'held' | 'absent';

/**
 * `ip_rollups.purge` (MOD-17-WRK-03, P-0843; TRX-617; plan §4.2; the table comment, [SQL]): deletes
 * the IP buckets older than the table's retention and drops a month partition once it is empty.
 *
 * - The retention is the database's own, `monthly_partition_retention('api_request_ip_rollups')`
 *   (30 days, migration 0008), so the period has one source.
 * - Rows go in batches, each in its own transaction, keyed by `(tableoid, ctid)`: the table has a
 *   composite key and is partitioned, so the row address is unique only with its partition.
 * - A past month partition with no row left is offered to `detach_monthly_partition()` (0008), the
 *   one DDL path (coordinator, 22 Dec 2026): it re-checks the month and the retention itself, so a
 *   month inside retention answers `kept`. MOD-00's monthly `partitions.retain` drops the same
 *   months; this daily job only gets there sooner.
 *
 * Idempotent: a second run finds nothing. Destructive: never run on demand (`run_now_allowed` false,
 * migration 0001). Schedule: `worker_jobs.cron` (migration 0188, 03:40 UTC). Counts only in the log.
 */
export const ipRollupsPurge = defineJob({
  name: 'ip_rollups.purge',
  async handle(_payload, { database, logger, signal }): Promise<RetentionOutput> {
    let deleted = 0;
    for (;;) {
      if (signal?.aborted) break;
      const removed = await withWorkerTx(database, async (tx) => {
        const rows = (await tx.execute(sql`
          DELETE FROM api_request_ip_rollups
           WHERE (tableoid, ctid) IN (
             SELECT tableoid, ctid FROM api_request_ip_rollups
              WHERE bucket_start < now() - monthly_partition_retention(${TABLE})
              LIMIT ${IP_ROLLUPS_PURGE_BATCH})
          RETURNING 1`)) as unknown as unknown[];
        return rows.length;
      });
      deleted += removed;
      if (removed < IP_ROLLUPS_PURGE_BATCH) break;
    }

    // The past month partitions that are now empty; the current and future months never qualify.
    const empty = signal?.aborted
      ? []
      : await database.sql<{ month: string }[]>`
          SELECT to_char(m.month, 'YYYY-MM-DD') AS month
            FROM (SELECT to_date(substring(c.relname FROM '_p([0-9]{6})$'), 'YYYYMM') AS month
                    FROM pg_inherits i
                    JOIN pg_class c ON c.oid = i.inhrelid
                   WHERE i.inhparent = to_regclass(${`public.${TABLE}`})
                     AND c.relname ~ ${`^${TABLE}_p[0-9]{6}$`}) m
           WHERE m.month < date_trunc('month', now())
             AND NOT EXISTS (SELECT 1 FROM api_request_ip_rollups r
                              WHERE r.bucket_start >= m.month
                                AND r.bucket_start < m.month + interval '1 month')
           ORDER BY 1`;
    const counts: Record<Outcome, number> = { dropped: 0, kept: 0, held: 0, absent: 0 };
    const dropped: string[] = [];
    for (const { month } of empty) {
      if (signal?.aborted) break;
      const [row] = await database.sql<{ outcome: Outcome }[]>`
        SELECT detach_monthly_partition(${TABLE}, ${month}::date) AS outcome`;
      const outcome = row?.outcome ?? 'absent';
      counts[outcome] += 1;
      if (outcome === 'dropped') dropped.push(month.slice(0, 7));
    }
    logger.info('ip rollups purged', { deleted, ...counts, dropped });
    // P-1336 (GAP-MOD16-56): the IP buckets deleted (an emptied partition holds no rows).
    return { rows_affected: { request_logs: deleted } };
  },
});
