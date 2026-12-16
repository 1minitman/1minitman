-- MOD-10-API-03 (P-0508; TRX-296; MOD-10 plan §4.2, rule 3; GAP-MOD10-26, GAP-MOD10-29).
--
-- 1. `billing.sync` polls (GAP-MOD10-26; coordinator, 14 Dec 2026). No queue carries a stored
--    webhook to its handler yet (GAP-MOD00-29), so the job runs every minute and claims the
--    RevenueCat events still `received`, oldest first. A failed event is left to `webhooks.retry`.
-- 2. `transactions.fulfilment_pending_at` (GAP-MOD10-29): a store Black Badge purchase is recorded
--    before MOD-10-API-09's BadgePayment adapter can grant the badge. Such a row carries the time
--    it was recorded until the adapter fulfils it, so A19 lists every member who paid and is still
--    waiting. Blocking for launch until the adapter lands.
--
-- Run notes
--   * Additive (a nullable column and a partial index) and data only otherwise; safe on a live
--     database. Re-running changes nothing.
--   * Down: drop the index and the column; set the `billing.sync` cron back to NULL and its
--     schedule to 'on webhook'.

UPDATE worker_jobs
   SET cron = '* * * * *', schedule = 'every minute (polls received RevenueCat events)'
 WHERE name = 'billing.sync' AND cron IS NULL;

ALTER TABLE transactions ADD COLUMN IF NOT EXISTS fulfilment_pending_at timestamptz;
COMMENT ON COLUMN transactions.fulfilment_pending_at IS 'GAP-MOD10-29: set when a paid product could not be fulfilled yet (a store Black Badge purchase before the BadgePayment adapter); cleared when it is. A19 lists the rows where it is set.';
CREATE INDEX IF NOT EXISTS idx_transactions_fulfilment_pending
  ON transactions (fulfilment_pending_at) WHERE fulfilment_pending_at IS NOT NULL;
