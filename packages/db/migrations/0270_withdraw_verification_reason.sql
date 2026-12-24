-- Migration 0270 (P-0967, TRX-742; MOD-06 rule 23; coordinator, 24 Dec 2026).
--
-- A forced re-verification that is not approved withdraws verification exactly as PM4 rule 21
-- does (MOD-06 plan §4.3 rule 21; withdraw_verification(), 0076, as 0115 left it): the badge grant
-- is revoked, a paid role falls to BASIC, `is_verified` clears and the role is recomputed; billing
-- is untouched. The role changes only inside a definer (trg_users_role_by_definer, 0115), and
-- withdraw_verification(uuid) writes PM4's own labels: `biometric_consent_withdrawn`, by the
-- member. So this adds withdraw_verification(uuid, text, actor_kind_t, uuid): 0115's body, word
-- for word, with the reason and the actor as arguments, and an admin change naming its admin
-- (as revoke_entitlement() asks). The decision path calls it with
-- `reverification_not_approved`, 'admin' and the reviewer.
--
-- withdraw_verification(uuid) is not changed: PM4 keeps its labels exactly (its tests, and
-- change-set-0270.test.ts, hold that).
--
-- Grants: EXECUTE for app_admin_api in roles.sql, and here when the role exists (a migration runs
-- before the roles step on a fresh cluster). Down: DROP FUNCTION withdraw_verification(uuid, text,
-- actor_kind_t, uuid).

CREATE OR REPLACE FUNCTION withdraw_verification(
  p_user uuid, p_reason text, p_actor actor_kind_t, p_admin uuid DEFAULT NULL)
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
  ELSIF p_actor = 'admin' AND p_admin IS NULL THEN
    RAISE EXCEPTION 'an admin change names its admin' USING ERRCODE = '22004';
  END IF;
  IF p_reason IS NULL OR p_reason = '' THEN
    RAISE EXCEPTION 'a withdrawal names its reason' USING ERRCODE = '22004';
  END IF;
  SELECT u.role, u.plan INTO v_role, v_plan FROM public.users u WHERE u.id = p_user FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE public.entitlement_grants SET revoked_at = now(), revoke_reason = p_reason
   WHERE user_id = p_user AND source = 'badge' AND revoked_at IS NULL;
  IF v_role IN ('ACTIVE', 'CLASSIC', 'SUPER') THEN
    UPDATE public.users SET role = 'BASIC', role_recomputed_at = now() WHERE id = p_user;
    INSERT INTO public.role_history (user_id, from_role, to_role, from_plan, to_plan, reason, actor_kind,
                                     admin_id)
    VALUES (p_user, v_role, 'BASIC', v_plan, v_plan, p_reason, p_actor, p_admin);
  END IF;
  UPDATE public.users SET is_verified = false, verified_at = NULL WHERE id = p_user AND is_verified;
  PERFORM public.refresh_member_role(p_user, p_reason, p_actor, p_admin);
END $$;

REVOKE ALL ON FUNCTION withdraw_verification(uuid, text, actor_kind_t, uuid) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_admin_api') THEN
    GRANT EXECUTE ON FUNCTION withdraw_verification(uuid, text, actor_kind_t, uuid) TO app_admin_api;
  END IF;
END $$;
