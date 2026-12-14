-- 0115 · MOD-10-API-02 (P-0507; TRX-295; MOD-10 plan §4.2, §4.3 rules 4 and 18, §8 task 3;
-- GAP-MOD10-20..22). The entitlement service's database half.
--
-- 1. Rule 4 ("only the entitlement service writes entitlement_grants; roles change only through
--    refresh_member_role(), which writes role_history"), enforced by the database:
--      * grant_entitlement() and revoke_entitlement(): the only writers of `entitlement_grants`.
--        Each recomputes the role through refresh_member_role() in the same transaction.
--      * roles/roles.sql takes INSERT, UPDATE and DELETE on `entitlement_grants` and `role_history`
--        from app_api, app_admin_api and app_worker (GAP-MOD10-20).
--      * trg_users_role_by_definer refuses a change of `users.role` or `plan` unless the current
--        user is the table's owner, which inside a SECURITY DEFINER function it is. A column grant
--        cannot be subtracted from the logins' table-wide UPDATE without re-granting every other
--        column, so the rule is a trigger. The trigger function is not a definer: it must see the
--        caller's current_user. Inserts keep the column defaults (BASIC, free) and are not checked.
-- 2. Who may grant what (GAP-MOD10-22). Every function has the 0007 actor guard (0007's header: a
--    member context must name the member the call is about; with no member context only a login
--    with BYPASSRLS or the owner may call), search_path pinned, EXECUTE from roles.sql only:
--      * system (the worker, billing.sync and the ports): every source;
--      * admin (p_admin required): `badge` (A13 approval), `admin_comp`, `restriction_credit`;
--      * member: never grants; revokes only their own `badge` grant (PM4 withdrawal).
--    grant_entitlement() is idempotent on (user, source, source_id, starts_at) for a live grant
--    given an explicit start, so a webhook replay writes nothing. A revoked grant does not block a
--    new one with the same key: the grace fix (#499) revokes and grants again for one period.
--    A late purchase replay after a refund is stopped upstream, where billing.sync asks the store
--    for the subscription's state before it grants. revoke_entitlement() is idempotent; an unknown
--    grant raises P0002.
-- 3. refresh_member_role() (0076's definer body) also refuses p_actor 'admin' without p_admin
--    outside a member context, so every admin row in role_history names its admin.
-- 4. withdraw_verification() (0076) now revokes the member's badge grant itself, which the member
--    API did directly before and may no longer.
-- 5. Rule 18 ("a matrix change is visible in GET /v1/me/entitlements within one request";
--    GAP-MOD10-21): `entitlement_matrix_version` holds one number, raised by a statement trigger on
--    every change to `role_entitlements`. The resolver keeps it in each cached record and reloads a
--    record whose number is not the current one. The app logins read it and never write it.
--
-- Run notes
--   * Functions, one trigger, one small table; no data changes beyond the version row. Safe on a
--     live database; re-running changes nothing.
--   * Down: drop the trigger on users, the matrix trigger, the table and the two new functions;
--     re-create refresh_member_role() and withdraw_verification() from 0076; restore the grants in
--     roles.sql.

-- 1. users.role and plan only through a definer -----------------------------------------------------
CREATE OR REPLACE FUNCTION users_role_by_definer() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF (NEW.role IS DISTINCT FROM OLD.role OR NEW.plan IS DISTINCT FROM OLD.plan)
     AND NOT pg_has_role(current_user,
                         (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID),
                         'MEMBER') THEN
    RAISE EXCEPTION 'users.role and plan change only through refresh_member_role()'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
COMMENT ON FUNCTION users_role_by_definer() IS
  'MOD-10 rule 4 (P-0507, TRX-295): a role or plan change outside a SECURITY DEFINER function (where current_user is the owner) is refused (42501).';

DROP TRIGGER IF EXISTS trg_users_role_by_definer ON users;
CREATE TRIGGER trg_users_role_by_definer BEFORE UPDATE OF role, plan ON users
  FOR EACH ROW EXECUTE FUNCTION users_role_by_definer();

-- 3. refresh_member_role(): admin rows name their admin -------------------------------------------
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
  ELSIF p_actor = 'admin' AND p_admin IS NULL THEN
    RAISE EXCEPTION 'an admin change names its admin' USING ERRCODE = '22004';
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

-- 2. grant_entitlement() and revoke_entitlement() ----------------------------------------------------
CREATE OR REPLACE FUNCTION grant_entitlement(
  p_user uuid, p_source grant_source_t, p_source_id uuid, p_plan plan_t,
  p_starts_at timestamptz, p_ends_at timestamptz, p_reason text,
  p_actor actor_kind_t DEFAULT 'system', p_admin uuid DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_id uuid;
BEGIN
  -- 0007 actor guard: a member never grants.
  IF app_current_user_id() IS NOT NULL THEN
    RAISE EXCEPTION 'a member does not grant entitlements' USING ERRCODE = '42501';
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  IF p_actor = 'member' THEN
    RAISE EXCEPTION 'a member does not grant entitlements' USING ERRCODE = '42501';
  ELSIF p_actor = 'admin' AND p_admin IS NULL THEN
    RAISE EXCEPTION 'an admin change names its admin' USING ERRCODE = '22004';
  ELSIF p_actor = 'admin' AND p_source NOT IN ('badge', 'admin_comp', 'restriction_credit') THEN
    RAISE EXCEPTION 'an admin does not grant %', p_source USING ERRCODE = '42501';
  END IF;
  IF p_starts_at IS NOT NULL THEN
    SELECT g.id INTO v_id FROM public.entitlement_grants g
     WHERE g.user_id = p_user AND g.source = p_source AND g.source_id IS NOT DISTINCT FROM p_source_id
       AND g.starts_at = p_starts_at AND g.revoked_at IS NULL
     LIMIT 1;
    IF FOUND THEN RETURN v_id; END IF;
  END IF;
  INSERT INTO public.entitlement_grants (user_id, source, source_id, plan_code, grants_verified,
                                         starts_at, ends_at, admin_id)
  VALUES (p_user, p_source, p_source_id, p_plan, p_source = 'badge',
          coalesce(p_starts_at, now()), p_ends_at, CASE WHEN p_actor = 'admin' THEN p_admin END)
  RETURNING id INTO v_id;
  PERFORM public.refresh_member_role(p_user, p_reason, p_actor, p_admin);
  RETURN v_id;
END $$;
COMMENT ON FUNCTION grant_entitlement(uuid, grant_source_t, uuid, plan_t, timestamptz, timestamptz, text, actor_kind_t, uuid) IS
  'MOD-10 rule 4 (P-0507, TRX-295): the only writer of entitlement_grants rows; recomputes the role. System: any source; admin: badge, admin_comp, restriction_credit; member: never. Idempotent for a live grant on (user, source, source_id, starts_at) given a start; a revoked one does not block a new grant.';

CREATE OR REPLACE FUNCTION revoke_entitlement(
  p_grant uuid, p_reason text, p_actor actor_kind_t DEFAULT 'system', p_admin uuid DEFAULT NULL)
RETURNS member_role_t LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_user uuid; v_source grant_source_t; v_revoked timestamptz; v_role member_role_t;
BEGIN
  SELECT g.user_id, g.source, g.revoked_at INTO v_user, v_source, v_revoked
    FROM public.entitlement_grants g WHERE g.id = p_grant FOR UPDATE;
  -- 0007 actor guard: a member revokes only their own badge grant.
  IF app_current_user_id() IS NOT NULL THEN
    IF NOT FOUND OR v_user IS DISTINCT FROM app_current_user_id() OR v_source <> 'badge' THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  ELSIF p_actor = 'admin' AND p_admin IS NULL THEN
    RAISE EXCEPTION 'an admin change names its admin' USING ERRCODE = '22004';
  END IF;
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'no grant %', p_grant USING ERRCODE = 'P0002';
  END IF;
  IF v_revoked IS NULL THEN
    UPDATE public.entitlement_grants SET revoked_at = now(), revoke_reason = p_reason WHERE id = p_grant;
    RETURN public.refresh_member_role(v_user, p_reason, p_actor, p_admin);
  END IF;
  SELECT u.role INTO v_role FROM public.users u WHERE u.id = v_user;
  RETURN v_role;
END $$;
COMMENT ON FUNCTION revoke_entitlement(uuid, text, actor_kind_t, uuid) IS
  'MOD-10 rule 4 (P-0507, TRX-295): revokes one grant (idempotent; P0002 for an unknown one) and recomputes the role. A member revokes only their own badge grant.';

-- 4. withdraw_verification(): the badge grant goes inside the definer ---------------------------------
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
  UPDATE public.entitlement_grants SET revoked_at = now(), revoke_reason = 'biometric_consent_withdrawn'
   WHERE user_id = p_user AND source = 'badge' AND revoked_at IS NULL;
  IF v_role IN ('ACTIVE', 'CLASSIC', 'SUPER') THEN
    UPDATE public.users SET role = 'BASIC', role_recomputed_at = now() WHERE id = p_user;
    INSERT INTO public.role_history (user_id, from_role, to_role, from_plan, to_plan, reason, actor_kind)
    VALUES (p_user, v_role, 'BASIC', v_plan, v_plan, 'biometric_consent_withdrawn', 'member');
  END IF;
  UPDATE public.users SET is_verified = false, verified_at = NULL WHERE id = p_user AND is_verified;
  PERFORM public.refresh_member_role(p_user, 'biometric_consent_withdrawn', 'member');
END $$;

REVOKE ALL ON FUNCTION refresh_member_role(uuid, text, actor_kind_t, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION grant_entitlement(uuid, grant_source_t, uuid, plan_t, timestamptz, timestamptz, text, actor_kind_t, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION revoke_entitlement(uuid, text, actor_kind_t, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION withdraw_verification(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION users_role_by_definer() FROM PUBLIC;

-- 5. The matrix version (rule 18) -----------------------------------------------------------------
CREATE TABLE IF NOT EXISTS entitlement_matrix_version (
  id         boolean PRIMARY KEY DEFAULT true CHECK (id),
  version    bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  changed_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE entitlement_matrix_version IS
  'MOD-10 rule 18 (P-0507, TRX-295; GAP-MOD10-21): one row; raised on every change to role_entitlements. A cached entitlement record (Redis ent:{user_id}) holding another version is reloaded. PII: none.';
INSERT INTO entitlement_matrix_version (id) VALUES (true) ON CONFLICT (id) DO NOTHING;

CREATE OR REPLACE FUNCTION bump_entitlement_matrix_version() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE public.entitlement_matrix_version SET version = version + 1, changed_at = now() WHERE id;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION bump_entitlement_matrix_version() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_role_entitlements_version ON role_entitlements;
CREATE TRIGGER trg_role_entitlements_version
  AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON role_entitlements
  FOR EACH STATEMENT EXECUTE FUNCTION bump_entitlement_matrix_version();
