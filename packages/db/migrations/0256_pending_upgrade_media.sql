-- 0256 · MOD-10 / MOD-04: media taken above the current cap in an upgrade flow, kept hidden until
-- the plan is held (P-0886; TRX-661; TRX-068; closes GAP-MOD10-13's pending-upgrade writer and
-- GAP-MOD04-02's media half), as ruled by api-coordinator on 23 Dec 2026. Phase: expand; one
-- column, one config key, two functions added, one function body redefined.
--
-- P4 and GD4 take photos and clips up to the target plan's cap before payment (TRX-068). The API
-- honours `upgrade_plan` on `POST /v1/media/upload-url` only for a verified member below that plan;
-- what lands above the member's current cap is kept hidden with `hidden_reason = 'pending_upgrade'`
-- (the CHECK has allowed it since 0048) until the plan is held, or deleted after
-- `media.pending_upgrade_days` if it never is.
--
-- 1. `media_assets.upgrade_plan`: the plan an upload was taken for (premium or gold; NULL outside
--    a flow), written by the member API with the upload, so the complete step knows the flow.
-- 2. `media.pending_upgrade_days`: how long such media waits for the upgrade. PROPOSED 30, as
--    `pending_actions`' own 30 days; no owner decision sets it (GAP-MOD10-104). An admin may change
--    it within 1..365. `lapse.purge` deletes a slot still hidden past its `hidden_until`, and its
--    asset (soft-deleted for the object purge), as it does a lapsed plan's.
-- 3. hide_pending_upgrade(member, media): under the member's media lock (0096), marks one of the
--    member's own visible, non-main slots `pending_upgrade` until now + the key (30 when the key is
--    missing or not a whole number in range). A slot with any other hide is left as it is. 0007
--    actor guard. Granted to the member API (roles.sql).
-- 4. restore_pending_upgrade(member, role): with nothing hidden for an upgrade it returns at once.
--    Otherwise, under the member's media lock, shows `pending_upgrade` photos and clips again,
--    lowest position first, while the visible slots of that kind are under the role's
--    `media.photos_max` / `media.clips_max` (a null value: no limit), as restore_plan_lapsed (0232)
--    does for a lapse; another reason's hide never moves and does not count. When none is left
--    hidden for an upgrade, the member's `profile_media_removed_hides` rows of that reason are
--    deleted under the same lock (GAP-MOD10-13), so a photo removed during the flow and added back
--    after paying is not hidden again. No grant: called only from refresh_member_role().
-- 5. refresh_member_role(): 0232's body (the latest; no later migration redefines it), with one
--    added call: after restore_plan_lapsed() (what a lapse hid was paid for first, so it takes the
--    room first), restore_pending_upgrade(). Signature, SECURITY DEFINER, SET search_path and the
--    grant in roles/roles.sql are unchanged; REVOKE FROM PUBLIC is asserted again.
--
-- Run notes
--   * Every statement is safe to run a second time.
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0007, 0062, 0163, 0204, 0214 and 0251.
--   * Run `pnpm db:roles` straight after this file: the new grants live there.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts

-- 1.
ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS upgrade_plan plan_t;
ALTER TABLE media_assets DROP CONSTRAINT IF EXISTS ck_media_assets_upgrade_plan;
ALTER TABLE media_assets ADD CONSTRAINT ck_media_assets_upgrade_plan
  CHECK (upgrade_plan IS NULL OR (upgrade_plan IN ('premium', 'gold') AND kind IN ('photo', 'clip')));
COMMENT ON COLUMN media_assets.upgrade_plan IS
  'P-0886 (TRX-661): the plan a photo or clip was uploaded for in an upgrade flow (P4, GD4); NULL outside one.';

-- 2.
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('media.pending_upgrade_days', '30', 'int',
   'Upgrade flow: photos and clips taken above the current plan''s cap stay hidden this many days waiting for the upgrade, then are deleted',
   false, 'TRX-661; GAP-MOD10-104 (proposed)', 1, 365, 'days', 'presence')
ON CONFLICT (key) DO NOTHING;

-- 3.
CREATE OR REPLACE FUNCTION hide_pending_upgrade(p_member uuid, p_media uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_raw jsonb; v_days int := 30;
BEGIN
  -- 0007 actor guard (see the header of 0007).
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  -- The member's media lock, before any row is read (0096).
  PERFORM pg_advisory_xact_lock(hashtextextended('media:' || p_member::text, 0));
  SELECT value INTO v_raw FROM public.remote_config WHERE key = 'media.pending_upgrade_days';
  IF jsonb_typeof(v_raw) = 'number' AND (v_raw #>> '{}') ~ '^[0-9]+$'
     AND (v_raw #>> '{}')::int BETWEEN 1 AND 365 THEN
    v_days := (v_raw #>> '{}')::int;
  END IF;
  UPDATE public.profile_media
     SET hidden_reason = 'pending_upgrade', hidden_until = now() + make_interval(days => v_days)
   WHERE user_id = p_member AND media_id = p_media AND NOT is_main AND hidden_reason IS NULL;
END $$;
REVOKE ALL ON FUNCTION hide_pending_upgrade(uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION hide_pending_upgrade(uuid, uuid) IS 'P-0886 (TRX-661): hides one of p_member''s own visible, non-main slots as pending_upgrade until now + media.pending_upgrade_days (30 when unset); another hide is left alone. Holds the member''s media lock. 0007 actor guard.';

-- 4.
CREATE OR REPLACE FUNCTION restore_pending_upgrade(p_user uuid, p_role member_role_t)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_limit jsonb; v_kind text; v_free int;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.profile_media
                  WHERE user_id = p_user AND hidden_reason = 'pending_upgrade')
     AND NOT EXISTS (SELECT 1 FROM public.profile_media_removed_hides
                      WHERE user_id = p_user AND hidden_reason = 'pending_upgrade') THEN
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('media:' || p_user::text, 0));

  FOREACH v_kind IN ARRAY ARRAY['photo', 'clip'] LOOP
    SELECT re.value INTO v_limit FROM public.role_entitlements re
     WHERE re.role = p_role
       AND re.entitlement_key = CASE v_kind WHEN 'photo' THEN 'media.photos_max' ELSE 'media.clips_max' END;
    IF v_limit IS NULL OR jsonb_typeof(v_limit) = 'null' THEN
      v_free := NULL;
    ELSE
      SELECT greatest((v_limit #>> '{}')::int - count(*)::int, 0) INTO v_free
        FROM public.profile_media
       WHERE user_id = p_user AND kind = v_kind::media_kind_t AND hidden_reason IS NULL;
    END IF;
    CONTINUE WHEN v_free = 0;
    -- Locked and limited once, in a CTE, as restore_plan_lapsed does (0232, #786).
    WITH back AS MATERIALIZED (
      SELECT media_id FROM public.profile_media
       WHERE user_id = p_user AND kind = v_kind::media_kind_t
         AND hidden_reason = 'pending_upgrade'
       ORDER BY position, media_id
       LIMIT v_free
       FOR UPDATE)
    UPDATE public.profile_media pm SET hidden_reason = NULL, hidden_until = NULL
      FROM back
     WHERE pm.user_id = p_user AND pm.media_id = back.media_id;
  END LOOP;

  -- GAP-MOD10-13: the upgrade is done once nothing waits for it; a removed slot's recorded
  -- pending_upgrade hide then goes too, so the photo added back is not hidden again.
  IF NOT EXISTS (SELECT 1 FROM public.profile_media
                  WHERE user_id = p_user AND hidden_reason = 'pending_upgrade') THEN
    DELETE FROM public.profile_media_removed_hides
     WHERE user_id = p_user AND hidden_reason = 'pending_upgrade';
  END IF;
END $$;
REVOKE ALL ON FUNCTION restore_pending_upgrade(uuid, member_role_t) FROM PUBLIC;
COMMENT ON FUNCTION restore_pending_upgrade(uuid, member_role_t) IS 'P-0886 (TRX-661): shows pending_upgrade media up to the role''s limits (lowest position first); once none is left hidden for an upgrade, deletes the member''s pending_upgrade removed-slot hides. Returns at once when there is nothing to do. Called only from refresh_member_role().';

-- 5.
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
    -- 0232 (P-0820): a plan drop hides what the new role does not allow; anything else shows
    -- again what a lapse hid, up to the new role's limits.
    IF v_new_plan < v_old_plan THEN
      PERFORM public.apply_plan_lapse(p_user, v_old_plan, v_new_role);
    ELSE
      PERFORM public.restore_plan_lapsed(p_user, v_new_role);
      -- 0256 (P-0886): then what an upgrade flow took above the old cap, in the room left.
      PERFORM public.restore_pending_upgrade(p_user, v_new_role);
    END IF;
  END IF;
  RETURN v_new_role;
END $$;

REVOKE ALL ON FUNCTION refresh_member_role(uuid, text, actor_kind_t, uuid) FROM PUBLIC;
