-- 0195 · MOD-07-WRK-01 `feed.refill` (P-0622; TRX-405). Phase: expand; data only.
--
-- The catalogue row of `feed.refill` ("on low deck", baseline) gets its cron now that its handler
-- is built: every minute (TRX-049: `worker_jobs.cron` is the one source of a schedule). The deck
-- adds a member's tab to the Redis set `feed:refill` when its cached list runs low; each run pops a
-- bounded batch and rebuilds those lists from discovery_candidates() (0194). The worker's EXECUTE
-- on that function is granted in roles.sql.
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file.
--   * Safe to run a second time: only a NULL cron is set, so a schedule an editor changed is kept.

UPDATE worker_jobs SET cron = '* * * * *' WHERE name = 'feed.refill' AND cron IS NULL;
