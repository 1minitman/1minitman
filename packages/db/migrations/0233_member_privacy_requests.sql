-- 0233 · MOD-16 follow-up: a member opens and reads their own privacy requests (P-0802; TRX-577;
-- closes GAP-MOD16-63), as ruled by api-coordinator on 21 Dec 2026. Phase: expand; one function
-- and one rate-limit policy added.
--
-- A suspended or banned member is refused `POST /v1/me/deletion` (409 `deletion_state`) and had no
-- in-app way to ask the DPO; the e-mail and web-form paths stood (P-0764). `POST /v1/me/privacy-
-- requests` now opens one, for an active, restricted, suspended or banned member. The member API
-- may insert into privacy_requests only an `erase_sensitive` row in its first state (0184), so the
-- whole step is one definer, which also holds the one-per-kind check under the member's row lock:
--
-- open_member_privacy_request(member, kind, field):
--   * 0007 actor guard: a member opens only their own.
--   * Kinds: access, rectify, object, restrict_processing, erase_account (22023 otherwise; the
--     data export and the sensitive-data withdrawal keep their own routes). `field`: required for
--     rectify, `birth_date` or `other` (with `other` the DPO follows up through the contact path;
--     a closed list, so no personal data is typed into a field A36 lists); NULL for the others
--     (22023 otherwise).
--   * Statuses: active, restricted, suspended, banned (55000 otherwise).
--   * One open request per kind: a request of the same kind still `open` or `in_progress` from any
--     source refuses with P0001 'privacy request open' (409 `privacy_request_open`), checked under
--     the member's own row lock, so two calls at once open one.
--   * `due_at`: now + `privacy.sla_days.<kind>` (rule 21), read here; a missing or invalid key
--     refuses (55000 'sla missing', 503), as the admin create does.
--   * The row: source `app`, `open`, PR-n from the column default.
--   * The DPO is told by 0212's trigger (`trg_privacy_requests_notify`): every new `app` request
--     gives each active holder of `privacy.requests` one `privacy.request_created` notice, as a
--     web-form request does; nothing more is written here.
--   Answers the request's id, reference and due date.
--
-- Erasure: an active or restricted member may still choose `erase_account` here as well as AS2's
-- self-service deletion (coordinator, 21 Dec 2026): the DPO path respects legal holds, and the
-- NDPA allows either.
--
-- Rate limit: `privacy.request`, 5 per 24 hours per account (coordinator, 21 Dec 2026).
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: the function's grant to app_api is there.
--   * Every statement is safe to run a second time.

CREATE OR REPLACE FUNCTION open_member_privacy_request(p_member uuid, p_kind privacy_request_t, p_field text)
RETURNS TABLE (id uuid, public_ref text, due_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_status account_status_t; v_days jsonb; v_id uuid; v_ref text; v_due timestamptz;
BEGIN
  -- 0007 actor guard.
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;

  IF p_kind NOT IN ('access', 'rectify', 'object', 'restrict_processing', 'erase_account') THEN
    RAISE EXCEPTION 'kind not open to members' USING ERRCODE = '22023';
  END IF;
  IF (p_kind = 'rectify') IS DISTINCT FROM (p_field IS NOT NULL)
     OR (p_field IS NOT NULL AND p_field NOT IN ('birth_date', 'other')) THEN
    RAISE EXCEPTION 'field' USING ERRCODE = '22023';
  END IF;

  -- The member's row first, as the deletion functions lock it: two calls at once wait here.
  SELECT u.status INTO v_status FROM public.users u
   WHERE u.id = p_member AND u.deleted_at IS NULL
   FOR UPDATE;
  IF NOT FOUND OR v_status NOT IN ('active', 'restricted', 'suspended', 'banned') THEN
    RAISE EXCEPTION 'account state' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM public.privacy_requests r
              WHERE r.user_id = p_member AND r.kind = p_kind
                AND r.status IN ('open', 'in_progress')) THEN
    RAISE EXCEPTION 'privacy request open' USING ERRCODE = 'P0001';
  END IF;

  SELECT rc.value INTO v_days FROM public.remote_config rc
   WHERE rc.key = 'privacy.sla_days.' || p_kind::text;
  IF v_days IS NULL OR jsonb_typeof(v_days) <> 'number' OR (v_days #>> '{}')::numeric < 1 THEN
    RAISE EXCEPTION 'sla missing' USING ERRCODE = '55000', DETAIL = 'privacy.sla_days.' || p_kind::text;
  END IF;

  INSERT INTO public.privacy_requests (user_id, kind, field, due_at, source)
  VALUES (p_member, p_kind, p_field, now() + make_interval(days => (v_days #>> '{}')::int), 'app')
  RETURNING privacy_requests.id, privacy_requests.public_ref, privacy_requests.due_at
  INTO v_id, v_ref, v_due;

  RETURN QUERY SELECT v_id, v_ref, v_due;
END $$;

REVOKE ALL ON FUNCTION open_member_privacy_request(uuid, privacy_request_t, text) FROM PUBLIC;
COMMENT ON FUNCTION open_member_privacy_request(uuid, privacy_request_t, text) IS
  'MOD-16 (0233, P-0802, TRX-577): a member opens their own privacy request (access, rectify with field birth_date or other, object, restrict_processing, erase_account) while active, restricted, suspended or banned; one open per kind (P0001); due from privacy.sla_days.<kind>; 0212''s trigger notifies the privacy.requests holders. Definer with the 0007 actor guard.';

INSERT INTO rate_limit_policies (key, scope, max_requests, window_seconds, lockout_seconds, applies_to, description) VALUES
  ('privacy.request', 'account', 5, 86400, NULL,
   'POST /v1/me/privacy-requests',
   '5 privacy requests a day per member (coordinator, 21 Dec 2026)')
ON CONFLICT (key) DO NOTHING;
