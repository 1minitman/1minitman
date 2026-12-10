// MOD-02-API-06 (GAP-MOD02-24, TRX-136) lets the admin API read job runs from pgboss.job. pg-boss
// creates that table the first time a worker starts, so on a new database `pnpm db:roles` runs
// before the table exists and its grant waits for the next run of db:roles. The worker closes that
// window: right after `boss.start()` it makes the same grant as the queue login, which owns the
// `pgboss` schema. Nothing beyond what db:roles grants; safe to run any number of times.
import { errorLabel, type Logger } from './logger';

/** Exactly the grant in `packages/db/roles/roles.sql` (the block made as app_queue). */
export const JOB_READ_GRANT = `DO $$
BEGIN
  GRANT USAGE ON SCHEMA pgboss TO app_admin_api;
  IF to_regclass('pgboss.job') IS NOT NULL THEN
    GRANT SELECT ON pgboss.job TO app_admin_api;
  END IF;
END $$`;

/** The part of pg-boss's database handle this needs (`boss.getDb()`). */
export interface QueueSql {
  executeSql(text: string, values?: unknown[]): Promise<unknown>;
}

/**
 * Grants the admin API read access to pgboss.job. A failure is logged with the error code and the
 * table name only, and the worker carries on starting: the Jobs page can wait, the queue cannot.
 * Returns whether the grant was made.
 */
export const grantJobReads = async (queue: QueueSql, logger: Logger): Promise<boolean> => {
  try {
    await queue.executeSql(JOB_READ_GRANT);
    return true;
  } catch (error) {
    logger.warn('queue grant failed', { table: 'pgboss.job', error: errorLabel(error) });
    return false;
  }
};
