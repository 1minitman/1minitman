-- 0207 · MOD-16-WRK-01, the member data export jobs (P-0691; TRX-468; GAP-MOD16-44; coordinator,
-- 18 Dec 2026). Phase: expand.
--
-- 1. `data_export_requests.claimed_at`: the lease of `export.build`. The API enqueues no job (its
--    login cannot reach the queue), so the job polls `requested` rows every minute and claims one
--    under FOR UPDATE SKIP LOCKED, as `exports.admin.build` does (TRX-118 (2)). A `building` row
--    whose claim is older than the job's lease is claimed again, because the worker that took it
--    stopped half-way; the job finishes a row only while its own claim still stands. This closes
--    GAP-MOD16-44.
-- 2. The two jobs' schedules (worker_jobs.cron; the rows are in 0001):
--    * `export.build` every minute;
--    * `exports.purge` daily at 03:20 UTC (03:30, 03:40, 03:45 and 03:50 already hold other daily
--      purges, `retention.purge` among them).
--
-- Run notes
--   * No data changes: the new column is null for every existing row.
--   * Safe to run a second time: ADD COLUMN IF NOT EXISTS, and a cron already set is kept.

ALTER TABLE data_export_requests ADD COLUMN IF NOT EXISTS claimed_at timestamptz;
COMMENT ON COLUMN data_export_requests.claimed_at IS
  'When export.build last claimed the row (its lease); a building row with an older claim is claimed again. MOD-16-WRK-01, migration 0207.';

UPDATE worker_jobs SET cron = '* * * * *' WHERE name = 'export.build' AND cron IS NULL;
UPDATE worker_jobs SET cron = '20 3 * * *' WHERE name = 'exports.purge' AND cron IS NULL;
