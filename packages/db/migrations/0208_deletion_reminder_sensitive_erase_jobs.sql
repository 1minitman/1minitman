-- 0208 · MOD-16-WRK-02, the deletion reminder and the sensitive-answer erasure (P-0692; TRX-469;
-- coordinator, 18 Dec 2026). Phase: expand; schedules only.
--
-- The two jobs' rows are in 0001 (worker_jobs); this file gives them their schedules:
--   * `deletion.remind` daily at 10:00 UTC: the day-7 N20 reminder reaches members in the day
--     (09:00 already holds another daily job);
--   * `sensitive.erase` daily at 04:20 UTC, clear of the 03:20–03:50 purges and 04:10's job: it
--     acts on the first run after a withdrawal (within the 30 days of MOD-16 rule 10).
-- `erasure.run` keeps no schedule until P-0697 (migration 0209).
--
-- Run notes
--   * No data changes. Safe to run a second time: a cron already set is kept.

UPDATE worker_jobs SET cron = '0 10 * * *' WHERE name = 'deletion.remind' AND cron IS NULL;
UPDATE worker_jobs SET cron = '20 4 * * *' WHERE name = 'sensitive.erase' AND cron IS NULL;
