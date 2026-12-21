-- 0216 · MOD-16-WRK-03, `holds.review` (P-0705; TRX-483; MOD-16 plan §4.2; coordinator ruling of
-- 21 Dec 2026). Phase: expand; a schedule only.
--
-- The job's row is 0001's (worker_jobs, daily, A36); this gives it its time: daily at 09:10 UTC,
-- in the working day, clear of 09:00's job. It notifies the requester and every active holder of
-- `privacy.legal_holds` of each protecting hold whose review date has passed, once per date.
--
-- Run notes
--   * No data changes. Safe to run a second time: a cron already set is kept.

UPDATE worker_jobs SET cron = '10 9 * * *' WHERE name = 'holds.review' AND cron IS NULL;
