-- MOD-11-WRK-01a (TRX-149). notifications.deliver v1, e-mail only: the schedule.
--
-- The job row was seeded with schedule 'continuous' and no cron, so the runner never started it.
-- It now starts every minute; each run takes the due e-mail rows one by one, then polls every
-- 2 seconds for about 50 seconds, so a one-time code leaves within seconds. Two runs never take
-- the same row (FOR UPDATE SKIP LOCKED). The catalogue's description and switch are unchanged.

UPDATE worker_jobs
   SET cron = '* * * * *', source_ref = 'TR §11; MOD-11-WRK-01a, TRX-149'
 WHERE name = 'notifications.deliver' AND cron IS NULL;
