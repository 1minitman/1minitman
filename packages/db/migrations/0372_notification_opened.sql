-- 0372 · P-1384 (TRX-1159; GAP-STD18-04; TRX-037; MOD-11): the app reports that a push was tapped.
-- Phase: expand (one function and its grant; no table, column or grant change on notifications).
--
-- `delivery_status_t` has had `opened` since 0001, and A26 reports opens, but nothing could set it:
-- app_api holds SELECT and INSERT on notifications only (roles.sql, P-0962), and no member endpoint
-- existed. `POST /v1/me/notifications/{id}/opened` calls this function from `openNotification`.
--
--   * mark_notification_opened(p_notification) moves the calling member's own push row from `sent`
--     or `delivered` to `opened` and answers true; a row already `opened` answers true and is not
--     written again (the route is idempotent). Anything else answers false and changes nothing:
--     no such row, another member's row, a row on another channel, or a push not sent (`queued`,
--     `batched`, `throttled`, `failed`, `suppressed`), which no device can have shown. The API
--     answers false as 404, so an id never tells whether it exists for someone else.
--   * SECURITY DEFINER because app_api has no UPDATE on notifications, which stays so; the caller
--     is app_current_user_id(), never an argument, so a member can only mark their own rows.
--   * The receipts job moves `sent` to `delivered` only (`WHERE status = 'sent'`), so it never
--     overwrites an `opened` row; a tap before the receipt arrives is kept as `opened`.
--
-- Run notes
--   * Run `pnpm db:roles` and `pnpm db:migrations-manifest` after this file.
--   * Merges after 0370 (P-1378).
CREATE OR REPLACE FUNCTION mark_notification_opened(p_notification uuid)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_member uuid := app_current_user_id();
  v_status delivery_status_t;
BEGIN
  -- The 0007 actor guard's member half: only a member transaction may call it.
  IF v_member IS NULL THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  SELECT n.status INTO v_status
    FROM notifications n
   WHERE n.id = p_notification AND n.user_id = v_member AND n.channel = 'push'
     FOR UPDATE;
  IF NOT FOUND OR v_status NOT IN ('sent', 'delivered', 'opened') THEN
    RETURN false;
  END IF;
  IF v_status <> 'opened' THEN
    UPDATE notifications SET status = 'opened' WHERE id = p_notification;
  END IF;
  RETURN true;
END $$;
COMMENT ON FUNCTION mark_notification_opened(uuid) IS
  'The calling member (app_current_user_id()) reports a tap on one of their own push notifications: sent or delivered becomes opened; already opened answers true unchanged; any other row (not theirs, not push, not sent) answers false and is untouched. POST /v1/me/notifications/{id}/opened. Migration 0372 (P-1384, TRX-1159, GAP-STD18-04).';
REVOKE ALL ON FUNCTION mark_notification_opened(uuid) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    GRANT EXECUTE ON FUNCTION mark_notification_opened(uuid) TO app_api;
  END IF;
END $$;
