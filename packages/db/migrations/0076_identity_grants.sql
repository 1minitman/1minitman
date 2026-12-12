-- 0076 · MOD-00-SEC-followup-identity-grants (P-0459, TRX-251; access review P-0443 items H5, H7 and
-- H2). Phase: expand; functions only. The grants themselves are in roles/roles.sql, which runs
-- after every migration.
--
-- The member API login (app_api) loses UPDATE on `users.status`, `role`, `plan` and `is_verified`,
-- SELECT on `users.email`, and UPDATE on the `profiles` columns a member must not set (roles.sql).
-- Four definer functions carry the paths that still need them, each with the 0007 actor guard
-- (0007's header: a member context must name the member the call is about; with no member
-- context only a login with BYPASSRLS or the owner may call), search_path pinned, and EXECUTE
-- granted by roles.sql to app_api only (PUBLIC revoked here):
--   * member_id_by_email(email): the live account for an e-mail, for sign-in, reset, sign-up and
--     OAuth, which run before there is a member context. Refused inside a member context, where
--     looking an account up by e-mail has no use.
--   * member_email(user): the member's own e-mail (GET /v1/me, re-authentication).
--   * complete_onboarding(user): the end of onboarding (status 'active', role 'BASIC'), with its
--     role_history row; only for an account still onboarding.
--   * set_profile_strength(user, score): the recomputed strength after a profile edit (the score is
--     computed by the API from the owner's weights, TRX-069), from 0 to 100.

CREATE OR REPLACE FUNCTION member_id_by_email(p_email citext)
RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_id uuid;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    RAISE EXCEPTION 'not available in a member context' USING ERRCODE = '42501';
  END IF;
  SELECT u.id INTO v_id FROM public.users u WHERE u.email = p_email AND u.deleted_at IS NULL;
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION member_email(p_user uuid)
RETURNS citext LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_email citext;
BEGIN
  -- 0007 actor guard.
  IF app_current_user_id() IS NOT NULL THEN
    IF p_user IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  SELECT u.email INTO v_email FROM public.users u WHERE u.id = p_user;
  RETURN v_email;
END $$;

CREATE OR REPLACE FUNCTION complete_onboarding(p_user uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_plan plan_t;
BEGIN
  -- 0007 actor guard.
  IF app_current_user_id() IS NOT NULL THEN
    IF p_user IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  UPDATE public.users
     SET status = 'active', role = 'BASIC', onboarding_completed_at = now(), updated_at = now()
   WHERE id = p_user AND status = 'onboarding'
  RETURNING plan INTO v_plan;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO public.role_history (user_id, from_role, to_role, from_plan, to_plan, reason, actor_kind)
  VALUES (p_user, NULL, 'BASIC', NULL, v_plan, 'signup_complete', 'member');
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION set_profile_strength(p_user uuid, p_score smallint)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  -- 0007 actor guard.
  IF app_current_user_id() IS NOT NULL THEN
    IF p_user IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  IF p_score IS NULL OR p_score < 0 OR p_score > 100 THEN
    RAISE EXCEPTION 'profile strength out of range: %', p_score USING ERRCODE = '22023';
  END IF;
  UPDATE public.profiles SET profile_strength = p_score
   WHERE user_id = p_user AND profile_strength IS DISTINCT FROM p_score;
END $$;

REVOKE ALL ON FUNCTION member_id_by_email(citext) FROM PUBLIC;
REVOKE ALL ON FUNCTION member_email(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION complete_onboarding(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION set_profile_strength(uuid, smallint) FROM PUBLIC;
