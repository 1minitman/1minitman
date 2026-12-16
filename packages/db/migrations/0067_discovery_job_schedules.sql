-- 0067 · MOD-07-WRK-01 (P-0435; TRX-239, GAP-MOD07-27). Phase: expand; data only.
--
-- The two MOD-07 jobs built here get their cron (TRX-049: `worker_jobs.cron` is the one source of
-- a schedule; a row does not start a job until its handler is registered):
--   * cooldowns.purge, daily ("Remove expired pair cooldowns"): 03:30 UTC, in the night's quiet
--     hours next to partitions and backups;
--   * quota.reset, hourly ("N10 at 18:00 local"): at the top of every hour, so each zone's 18:00 is
--     reached once.
-- feed.refill stays without a handler (pending) until the deck's wiring follow-up.
--
-- Safe to run a second time: only a NULL cron is set, so a schedule an editor changed is kept.

UPDATE worker_jobs SET cron = '30 3 * * *' WHERE name = 'cooldowns.purge' AND cron IS NULL;
UPDATE worker_jobs SET cron = '0 * * * *'  WHERE name = 'quota.reset'     AND cron IS NULL;
