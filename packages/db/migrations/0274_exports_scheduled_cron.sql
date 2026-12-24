-- 0274 · MOD-18-WRK-02 `exports.scheduled` (P-0956; TRX-731). Phase: expand. One catalogue row gets
-- its cron; nothing is added, dropped or changed otherwise.
--
-- The baseline catalogues exports.scheduled ("every 15 min", module A34) with no machine-readable
-- schedule, so the worker never runs it. The module seeds it (plan §6, ruling R20), as 0203 did for
-- stats.refresh: every 15 minutes. The job runs each due scheduled_exports row; which are due is
-- the row's next_run_at.
--
-- Run notes
--   * Names no role; no grant changes (app_worker already reads and writes the tables involved).
--   * Safe to run a second time: only a NULL cron is set, so a schedule an editor changed is kept.

UPDATE worker_jobs SET cron = '*/15 * * * *' WHERE name = 'exports.scheduled' AND cron IS NULL;
