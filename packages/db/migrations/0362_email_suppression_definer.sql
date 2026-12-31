-- 0362 · P-1354 (TRX-1129; GAP-MOD11-83): Resend bounce and complaint suppressions through a
-- definer, and the worker's direct INSERT on email_suppressions taken back.
--
-- Since P-0828 (TRX-602) the API's /webhooks/resend only stores the verified event; the worker's
-- `notifications.deliver` (apps/worker/src/notifications/resend-events.ts) turns each stored
-- `email.bounced` or `email.complained` event into an email_suppressions row, and it did so with a
-- direct INSERT as app_worker. That was the table's only direct insert by an app login: the member
-- unsubscribe goes through suppress_marketing_email() (0192, as the owner), app_api holds nothing
-- on the table (0267), and the admin API only reads and deletes rows. From here:
--   * record_email_suppression(email, reason) writes the row as the table's owner, exactly as the
--     worker did: reason `hard_bounce` or `complaint` only (anything else, or a null or address
--     without `@`, is refused with 22023); an existing `unsubscribe_marketing` row is raised to the
--     new reason, a `hard_bounce`, `complaint` or `manual` row is kept as it is. Returns nothing.
--   * Only app_worker may execute it; PUBLIC may not (0326).
--   * app_worker loses INSERT on email_suppressions. It keeps SELECT (the send-time check and the
--     broadcast plan read the list) and its other grants; the admin API's grants are unchanged.
-- roles.sql repeats the grant and the revoke after its blanket table grant, as CI's clean database
-- runs the roles after migrating.
--
-- Run notes
--   * Function and grants only; safe on a live database and to run a second time. The role
--     statements are guarded, as a migration may run before the roles exist (CI's clean database).
--   * Down: GRANT INSERT ON email_suppressions TO app_worker; DROP FUNCTION
--     record_email_suppression(citext, text). Deploy the worker that calls the function first.

CREATE OR REPLACE FUNCTION record_email_suppression(p_email citext, p_reason text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF p_reason IS NULL OR p_reason NOT IN ('hard_bounce', 'complaint') THEN
    RAISE EXCEPTION 'reason must be hard_bounce or complaint' USING ERRCODE = '22023';
  END IF;
  IF p_email IS NULL OR position('@' IN p_email::text) = 0 THEN
    RAISE EXCEPTION 'an e-mail address is required' USING ERRCODE = '22023';
  END IF;
  INSERT INTO email_suppressions (email, reason)
  VALUES (p_email, p_reason)
  ON CONFLICT (email) DO UPDATE SET reason = EXCLUDED.reason
   WHERE email_suppressions.reason = 'unsubscribe_marketing';
END;
$$;
REVOKE ALL ON FUNCTION record_email_suppression(citext, text) FROM PUBLIC;
COMMENT ON FUNCTION record_email_suppression(citext, text) IS
  'P-1354 (TRX-1129): a Resend hard bounce or complaint on the suppression list, for notifications.deliver (app_worker). Raises an unsubscribe_marketing row to the reason; keeps any other.';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_worker') THEN
    GRANT EXECUTE ON FUNCTION record_email_suppression(citext, text) TO app_worker;
    REVOKE INSERT ON email_suppressions FROM app_worker;
  END IF;
END $$;
