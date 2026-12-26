-- 0313 · P-1062 (TRX-838): two built jobs that never ran.
--
-- The runner schedules a job only when its `worker_jobs` row is active and has a cron
-- (apps/worker/src/platform/runner.ts); the baseline seeded these two with a schedule in words and
-- no cron, and no migration since gave them one (found by the P-1057 retention survey):
--   * `intro.audio.purge` (MOD-08-WRK-02, TRX-269): intro messages and voice notes are deleted 30
--     days on unless kept (DB-06 §5 row 6). Daily at 03:25 UTC, with the other purges.
--   * `restrictions.expire` (MOD-05-WRK-01, TRX-217): restrictions and suspensions past `ends_at`
--     are lifted as an admin lift is. Every 15 minutes, as its row says.
--   `apps/worker/src/jobs/schedule.integration.test.ts` now requires every active job to have a
--   cron, or to be started by an event (named with what starts it), or to be pending.
--
--   * Data only; safe on a live database and to run a second time. On its first run each job takes
--     everything already due: intro messages past 30 days, sanctions past their end.
--   * Down: cron NULL for both rows.

UPDATE worker_jobs SET cron = '25 3 * * *'
 WHERE name = 'intro.audio.purge' AND cron IS NULL;

UPDATE worker_jobs SET cron = '*/15 * * * *'
 WHERE name = 'restrictions.expire' AND cron IS NULL;
