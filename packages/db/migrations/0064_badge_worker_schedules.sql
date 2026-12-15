-- MOD-06-WRK-02 (P-0419; TRX-231; MOD-06 plan §4.2 "Jobs").
--
-- The three Black Badge jobs are catalogued in the baseline with no `cron`, and the runner
-- schedules only from `worker_jobs.cron` (TRX-049). Each gets its schedule here:
--
-- 1. `badge.reminders`, every 15 minutes, as the plan says.
-- 2. `badge.refund`, every 5 minutes. The baseline trigger is "on not_approved", but the API never
--    enqueues: the review decision leaves `refund_id` null on a `not_approved`, not-fraud
--    application, and this job polls for those rows (coordinator, 12 Dec 2026: the only refund
--    path). The schedule text says so.
-- 3. `liveness.purge`, daily at 03:30 UTC, as the plan says ("daily").
--
-- Run notes
--   * Data only; safe on a live database. Each UPDATE leaves a cron an operator already set.
--   * Down: set the three crons back to NULL and the refund schedule text to 'on not_approved'.

UPDATE worker_jobs SET cron = '*/15 * * * *' WHERE name = 'badge.reminders' AND cron IS NULL;
UPDATE worker_jobs SET cron = '*/5 * * * *', schedule = 'every 5 min (polls not_approved)'
 WHERE name = 'badge.refund' AND cron IS NULL;
UPDATE worker_jobs SET cron = '30 3 * * *' WHERE name = 'liveness.purge' AND cron IS NULL;
