-- 0073 · MOD-08-WRK-03 (P-0441; TRX-245; coordinator 12 Dec 2026): the schedule of `dm.expire`.
--
-- `dm.expire` runs hourly: every unanswered Direct Spec or group DM request (`pending` or
-- `filtered`) past `expires_at` becomes `expired` and its conversation is closed `expired`
-- (the close reason added by 0072, GAP-MOD08-20).
--
-- Run notes
--   * Safe to run a second time.

UPDATE worker_jobs SET cron = '0 * * * *' WHERE name = 'dm.expire' AND cron IS NULL;
