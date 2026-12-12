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
--   * set_profile_strength(user, score): the recomputed strength after a profile edit or a media
--     change (the score is computed from the owner's weights, TRX-069), from 0 to 100; also run by
--     the worker after media.process and by the admin API after an A13 moderation decision (both
--     logins have BYPASSRLS and already write `profiles` directly).
--   * withdraw_verification(user): a member's withdrawal of biometric consent (MOD-06, PM4): a paid
--     or verified-Free role falls back to BASIC with its role_history row, the Black Badge flag is
--     cleared, and the role is recomputed (refresh_member_role), under the reason
--     'biometric_consent_withdrawn'. Granted to app_api only.
--   * refresh_member_role(user, reason, actor, admin) (baseline): the role recompute that billing,
--     verification and moderation call (MOD-06's badge submission on the member API among them).
--     It writes users.role and plan, which app_api no longer may, so it now runs as definer with the
--     actor guard; in a member context the role_history row is always the member's own (actor
--     'member', no admin). The role itself comes from compute_member_role, never from the caller.
--     EXECUTE for the three app logins only.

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
CREATE OR REPLACE FUNCTION withdraw_verification(p_user uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_role member_role_t; v_plan plan_t;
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
  SELECT u.role, u.plan INTO v_role, v_plan FROM public.users u WHERE u.id = p_user FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF v_role IN ('ACTIVE', 'CLASSIC', 'SUPER') THEN
    UPDATE public.users SET role = 'BASIC', role_recomputed_at = now() WHERE id = p_user;
    INSERT INTO public.role_history (user_id, from_role, to_role, from_plan, to_plan, reason, actor_kind)
    VALUES (p_user, v_role, 'BASIC', v_plan, v_plan, 'biometric_consent_withdrawn', 'member');
  END IF;
  UPDATE public.users SET is_verified = false, verified_at = NULL WHERE id = p_user AND is_verified;
  PERFORM public.refresh_member_role(p_user, 'biometric_consent_withdrawn', 'member');
END $$;

CREATE OR REPLACE FUNCTION refresh_member_role(p_user uuid, p_reason text, p_actor actor_kind_t DEFAULT 'system', p_admin uuid DEFAULT NULL)
RETURNS member_role_t LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_old_role member_role_t; v_old_plan plan_t; v_new_role member_role_t; v_new_plan plan_t;
        v_actor actor_kind_t := p_actor; v_admin uuid := p_admin;
BEGIN
  -- 0007 actor guard; a member records only its own change.
  IF app_current_user_id() IS NOT NULL THEN
    IF p_user IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
    v_actor := 'member';
    v_admin := NULL;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  SELECT u.role, u.plan INTO v_old_role, v_old_plan FROM public.users u WHERE u.id = p_user FOR UPDATE;
  SELECT c.role, c.plan INTO v_new_role, v_new_plan FROM public.compute_member_role(p_user) c;
  IF v_new_role IS DISTINCT FROM v_old_role OR v_new_plan IS DISTINCT FROM v_old_plan THEN
    UPDATE public.users SET role = v_new_role, plan = v_new_plan, role_recomputed_at = now() WHERE id = p_user;
    INSERT INTO public.role_history (user_id, from_role, to_role, from_plan, to_plan, reason, actor_kind, admin_id)
    VALUES (p_user, v_old_role, v_new_role, v_old_plan, v_new_plan, p_reason, v_actor, v_admin);
  END IF;
  RETURN v_new_role;
END $$;

REVOKE ALL ON FUNCTION refresh_member_role(uuid, text, actor_kind_t, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION set_profile_strength(uuid, smallint) FROM PUBLIC;
REVOKE ALL ON FUNCTION withdraw_verification(uuid) FROM PUBLIC;
