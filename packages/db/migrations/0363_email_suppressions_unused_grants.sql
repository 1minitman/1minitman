-- 0363 · P-1359 (TRX-1134): two privileges on email_suppressions that no code uses, taken back.
--
-- The blanket table grant in roles.sql gives app_worker and app_admin_api SELECT, INSERT, UPDATE
-- and DELETE on every table; 0362 (P-1354) already took back app_worker's INSERT. Traced uses:
--   * app_worker reads the list (the send-time check in notifications.deliver and the broadcast
--     plan) and writes bounces and complaints only through record_email_suppression() (0362). It
--     never updates a row, so UPDATE goes. Its DELETE stays (coordinator, 31 Dec 2026): no job
--     deletes rows today (erasure keeps them; no retention job), only test cleanup does.
--   * app_admin_api lists, searches and removes rows (A26, delivery-logs.ts) and adds none: there
--     is no manual-add endpoint (GAP-MOD11-24, TRX-165). So INSERT goes. Its UPDATE stays: the
--     removal locks the row with SELECT ... FOR UPDATE, which needs UPDATE privilege.
--   * The member unsubscribe (suppress_marketing_email(), 0192) and record_email_suppression()
--     (0362) are SECURITY DEFINER and run as the owner; app_api holds nothing on the table (0267).
-- roles.sql repeats both revokes after its blanket table grant, as CI's clean database runs the
-- roles after migrating.
--
-- Run notes
--   * Grants only; safe on a live database and to run a second time. The statements are guarded,
--     as a migration may run before the roles exist (CI's clean database).
--   * Down: GRANT UPDATE ON email_suppressions TO app_worker; GRANT INSERT ON email_suppressions
--     TO app_admin_api.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_worker') THEN
    REVOKE UPDATE ON email_suppressions FROM app_worker;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_admin_api') THEN
    REVOKE INSERT ON email_suppressions FROM app_admin_api;
  END IF;
END $$;
