-- MOD-16-DB-followup-retention-cron (P-0578; TRX-363; GAP-MOD16-21). retention.purge's schedule.
--
-- The baseline catalogues retention.purge as 'daily' ([TR §11]) but leaves worker_jobs.cron NULL,
-- so the job, which has a handler since MOD-04-WRK-02 (TRX-207), never runs and retention is not
-- applied. Each task seeds its own crons (R20): this one now, because retention not running is a
-- privacy failure; the other six A36 jobs get theirs with their MOD-16-WRK tasks.
--
-- Neither the plan nor [TR §11] gives an hour, so the default is a coordinator decision of
-- 15 Dec 2026: daily at 03:30 UTC, off-peak, clear of backups.dump (02:00 daily) and the monthly
-- partitions.ensure (03:00 on the 1st) and partitions.retain (04:00 on the 1st). An existing
-- schedule is left as it is.

UPDATE worker_jobs SET cron = '30 3 * * *'
 WHERE name = 'retention.purge' AND cron IS NULL;
