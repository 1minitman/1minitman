import type { Database } from '@1minitman/db';
import { defineJob, type RetentionOutput } from '../platform/job';
import { errorLabel, type Logger } from '../platform/logger';
import { PARTITIONED_TABLES } from './partitions-ensure';

type Outcome = 'dropped' | 'kept' | 'held' | 'absent';

/**
 * `partitions.retain` ([TR §11], TRX-055): drops the monthly partitions whose whole month is past
 * the table's retention. The retention and every safety check live in the database
 * (`monthly_partition_retention()`, `detach_monthly_partition()`, migration 0008), so this job only
 * offers each past month: the current month and future months are never offered, and the function
 * refuses them anyway. Tables kept for aggregation, cold storage or by event, not by age, answer
 * `held` and keep all their partitions (GAP-MOD00-40). Idempotent: a second run finds nothing to
 * drop. Destructive: never run on demand (`run_now_allowed` is false). Schedule:
 * `worker_jobs.cron` (migration 0008).
 */
/** Rows deleted per call; each call is its own short transaction (review of #1026). */
export const PARTITION_ROW_BATCH = 5000;

/**
 * The rows past retention, one batch per call until a batch is short or the worker stops. A
 * failure is logged and the table's whole-month drops still run: the rows wait for the next day.
 */
export const purgeExpiredRows = async (
  database: Database,
  table: string,
  logger: Logger,
  signal?: AbortSignal,
  batch: number = PARTITION_ROW_BATCH,
): Promise<number> => {
  let total = 0;
  try {
    for (;;) {
      if (signal?.aborted) break;
      const [row] = await database.sql<{ rows: string }[]>`
        SELECT purge_expired_partition_rows(${table}, ${batch})::text AS rows`;
      const deleted = Number(row?.rows ?? 0);
      total += deleted;
      if (deleted < batch) break;
    }
  } catch (error) {
    logger.error('partition rows not purged', { table, error: errorLabel(error) });
  }
  return total;
};

/**
 * P-1336 (GAP-MOD16-56): the retention registry rule each table's rows count under. `messages` and
 * `group_messages` are partitioned for size, not retained by age here: no rule of this job.
 */
export const PARTITION_RULES: Partial<Record<(typeof PARTITIONED_TABLES)[number], string>> = {
  admin_audit_log: 'moderation_ledger',
  feed_impressions: 'feed_notifications',
  analytics_events: 'analytics_events',
  api_request_rollups: 'request_logs',
  api_request_samples: 'request_logs',
  api_request_ip_rollups: 'request_logs',
  edge_security_events: 'request_logs',
};

export const partitionsRetain = defineJob({
  name: 'partitions.retain',
  async handle(_payload, { database, logger, signal }): Promise<RetentionOutput> {
    // P-1336: the rows purged per rule. A dropped partition's rows are not counted, so a rule with
    // a table that dropped one this run is left out (unknown) rather than undercounted.
    const rows: Record<string, number> = {};
    const uncounted = new Set<string>();
    const output = (): RetentionOutput => {
      for (const rule of uncounted) delete rows[rule];
      return { rows_affected: rows };
    };
    for (const table of PARTITIONED_TABLES) {
      if (signal?.aborted) return output();
      // P-1058 (TRX-834): the rows past retention first, the default partition included, so a
      // table keeps to its period between the whole-month drops below (daily since 0314).
      const purged = await purgeExpiredRows(database, table, logger, signal);
      const months = await database.sql<{ month: string }[]>`
        SELECT to_char(to_date(substring(c.relname FROM '_p([0-9]{6})$'), 'YYYYMM'), 'YYYY-MM-DD') AS month
          FROM pg_inherits i
          JOIN pg_class c ON c.oid = i.inhrelid
         WHERE i.inhparent = to_regclass(${`public.${table}`})
           AND c.relname ~ ${`^${table}_p[0-9]{6}$`}
           AND to_date(substring(c.relname FROM '_p([0-9]{6})$'), 'YYYYMM') < date_trunc('month', now())
         ORDER BY 1`;
      const counts: Record<Outcome, number> = { dropped: 0, kept: 0, held: 0, absent: 0 };
      const dropped: string[] = [];
      for (const { month } of months) {
        const [row] = await database.sql<{ outcome: Outcome }[]>`
          SELECT detach_monthly_partition(${table}, ${month}::date) AS outcome`;
        const outcome = row?.outcome ?? 'absent';
        counts[outcome] += 1;
        if (outcome === 'dropped') dropped.push(month.slice(0, 7));
        if (outcome === 'held') break; // the whole table is held; no need to offer more months
      }
      logger.info('partitions retained', {
        table,
        ...counts,
        dropped,
        rows_purged: purged,
      });
      const rule = PARTITION_RULES[table];
      if (rule) {
        rows[rule] = (rows[rule] ?? 0) + purged;
        if (counts.dropped > 0) uncounted.add(rule);
      }
    }
    return output();
  },
});
