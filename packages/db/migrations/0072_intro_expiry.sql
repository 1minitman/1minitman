-- 0072 · MOD-08-WRK-01 (P-0440; TRX-242; GAP-MOD08-05, GAP-MOD08-20, coordinator 12 Dec 2026):
-- intro expiry.
--
-- 1. GAP-MOD08-20 (accepted): a conversation closed because its intro or its request expired is
--    closed `expired`; the close-reason CHECK gains that value. Expand only: every existing row
--    stays valid.
-- 2. `intro.expire` runs every 5 minutes, and also expires an intro whose decision window passed
--    (GAP-MOD08-05, accepted). The DM request expiry and its schedule follow in 0073 (MOD-08-WRK-03).
--
-- Run notes
--   * The CHECK swap takes a brief ACCESS EXCLUSIVE lock on `conversations` and validates every
--     row; the table is new (MOD-08 not live), so it is quick.
--   * Safe to run a second time.

ALTER TABLE conversations DROP CONSTRAINT IF EXISTS conversations_closed_reason_check;
ALTER TABLE conversations ADD CONSTRAINT conversations_closed_reason_check
  CHECK (closed_reason IN ('unmatched','blocked','account_deleted','moderation','declined','expired'));

UPDATE worker_jobs
   SET cron = '*/5 * * * *',
       description = 'Expire intro sessions past the start window or the decision window; close live sessions when their timer ends'
 WHERE name = 'intro.expire' AND cron IS NULL;
