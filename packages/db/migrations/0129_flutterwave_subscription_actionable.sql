-- 0129 · MOD-10-API-04b (P-0516; TRX-307; coordinator, 14 Dec 2026, option C)
--
-- flutterwave_subscription_actionable(subscription): whether the calling member's own live web
-- plan has a Flutterwave subscription id we can act on (numeric, not our `fw-tx:` fallback), for
-- the member API's change and cancel checks (GAP-MOD10-56). app_api may not read
-- `subscriptions.provider_subscription_id` (TRX-298, P-0510: the member API reads no vendor
-- reference), and this answers a yes or no, never the id: the id is read only off the member path,
-- by the worker, through a hand-off row (cancel:, downgrade:).
--
-- A definer with the 0007 actor guard and a pinned search path, as invoice_pdf_key (0118): in a
-- member context it answers false for any subscription not the member's, not Flutterwave's, or not
-- live (the statuses uq_subs_one_live counts); with no member context it is refused unless the
-- session holds the member role or bypasses row security. EXECUTE goes to app_api only
-- (roles.sql).
--
-- Run notes
--   * One function; no data changes. Safe on a live database; re-running changes nothing.
--   * Down: drop the function.

CREATE OR REPLACE FUNCTION flutterwave_subscription_actionable(p_subscription uuid)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  -- 0007 actor guard: a member asks only about their own subscription.
  IF app_current_user_id() IS NULL
     AND NOT (pg_has_role(session_user, current_user, 'MEMBER')
              OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM public.subscriptions s
     WHERE s.id = p_subscription AND s.provider = 'flutterwave'
       AND s.status IN ('trialing', 'active', 'grace', 'on_hold', 'cancelled', 'paused')
       AND s.provider_subscription_id ~ '^[0-9]+$'
       AND (app_current_user_id() IS NULL OR s.user_id = app_current_user_id()));
END $$;
REVOKE ALL ON FUNCTION flutterwave_subscription_actionable(uuid) FROM PUBLIC;
COMMENT ON FUNCTION flutterwave_subscription_actionable(uuid) IS 'MOD-10 (P-0516, TRX-307): whether the calling member''s own live web plan has a Flutterwave subscription id we can act on; never the id (TRX-298: the member API reads no vendor reference).';
