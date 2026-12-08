-- MOD-01-WRK-02 (TRX-118). Console exports: the build lease and the two job schedules.
--
-- 1. admin_exports.claimed_at: when exports.admin.build took the row. The job claims a `queued`
--    row, or a `building` row whose lease is older than 30 minutes (a worker that stopped
--    half-way), in a short transaction, builds the file outside any transaction, and finishes
--    only while claimed_at is still the value it set, so a reclaimed export is never finished
--    twice. NULL for a row never claimed.
-- 2. exports.admin.build has no job sent to it: the API leaves a `queued` row (TRX-117), so the
--    job runs every minute and looks for one.
-- 3. exports.admin.purge runs hourly, not daily: the file lives 24 hours ([DD §13B], the link of
--    rule 40), and a daily purge would leave it up to 48. It stays destructive and never runs on
--    demand.

ALTER TABLE admin_exports ADD COLUMN claimed_at timestamptz;
COMMENT ON COLUMN admin_exports.claimed_at IS 'When exports.admin.build last claimed the row (a 30-minute lease: a building row older than that is claimed again). NULL when never claimed. Migration 0011, TRX-118.';

UPDATE worker_jobs SET cron = '* * * * *'
 WHERE name = 'exports.admin.build' AND cron IS NULL;
UPDATE worker_jobs SET cron = '15 * * * *', schedule = 'hourly'
 WHERE name = 'exports.admin.purge' AND cron IS NULL;
