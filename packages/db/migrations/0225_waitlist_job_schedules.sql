-- 0225 · MOD-15-WRK-02a, the waitlist jobs' schedules (P-0766; TRX-541; GAP-MOD15-16), as ruled by
-- api-coordinator on 21 Dec 2026. Phase: expand; data only.
--
-- `waitlist.purge` (daily, 0001) and `beta_invites.expire` (hourly, 0001) were catalogued without
-- a cron, and the worker schedules only a row with one (`worker_jobs.cron` is the one source,
-- TRX-049): built without this, neither would ever run. Their handlers come with this change.
--
-- Run notes
--   * Changes a row only while its cron is still empty, so an owner's own schedule stays; safe
--     to run again.

UPDATE worker_jobs SET cron = '40 3 * * *'
 WHERE name = 'waitlist.purge' AND cron IS NULL;

UPDATE worker_jobs SET cron = '7 * * * *'
 WHERE name = 'beta_invites.expire' AND cron IS NULL;
