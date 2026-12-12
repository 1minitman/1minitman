-- 0070 · MOD-07-WRK-02 (P-0436; TRX-240; GAP-MOD07-05, GAP-MOD07-29, coordinator 12 Dec 2026): the
-- schedules of the two Spotlight jobs.
--
-- `spotlight.schedule` plans every day at 00:15 UTC (the current and the next ISO week, rotations
-- still ahead; idempotent on UNIQUE (user_id, week_start, turn_no)), so a member who becomes eligible
-- joins the coming rotations instead of waiting a week. `spotlight.start` runs every minute: it
-- starts due turns and closes ended ones. Both do nothing while Spotlight is off: the
-- `spotlight.enabled` flag off, or `spotlight.peak_window` or `spotlight.turn_minutes` not set (0062;
-- the owner's values).
--
-- Run notes
--   * No remote_config row: the three schedule keys were seeded by 0062.
--   * Safe to run a second time.

UPDATE worker_jobs SET cron = '15 0 * * *', schedule = 'daily 00:15 UTC'
 WHERE name = 'spotlight.schedule' AND cron IS NULL;
UPDATE worker_jobs SET cron = '* * * * *', schedule = 'every minute'
 WHERE name = 'spotlight.start' AND cron IS NULL;
