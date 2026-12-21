-- 0218 · MOD-09-API-followup-block-surface-blocked-list (P-0755; TRX-532): `blocked_list` becomes a
-- block surface, for H5's Undo of an unblock made on the blocked list (the app re-blocks from the
-- list it is on). Ruled by api-coordinator on 21 Dec 2026. Phase: expand; no data changes.
--
-- Two places name the surfaces, and both widen by exactly one value:
-- 1. the `blocks.surface` CHECK (0001 baseline): dropped and added again with `blocked_list`; every
--    existing row holds one of the earlier six, so it passes;
-- 2. block_member() (0099, SECURITY DEFINER; its only definition, 0106 does not touch it): the same
--    body, the same search_path and caller guards, with `blocked_list` in its one `p_surface` IN
--    list. The grant to app_api is in roles/roles.sql, which runs after every migration; REVOKE
--    FROM PUBLIC is asserted again here.
--
-- Run notes
--   * Safe to run a second time: the constraint is dropped IF EXISTS and the function replaced.
--   * Down: re-add the CHECK without blocked_list (after removing any such rows) and restore
--     0099's block_member().

ALTER TABLE blocks DROP CONSTRAINT IF EXISTS blocks_surface_check;
ALTER TABLE blocks ADD CONSTRAINT blocks_surface_check
  CHECK (surface IN ('chat_actions','spec_profile','dm_thread','call_ended','group','report','blocked_list'));

CREATE OR REPLACE FUNCTION block_member(p_actor uuid, p_target uuid, p_surface text, p_undo_seconds int)
RETURNS TABLE (o_block_id uuid, o_undo_until timestamptz, o_created boolean, o_conversation_ids uuid[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_id uuid;
  v_until timestamptz;
  v_created boolean := true;
BEGIN
  -- 0007 actor guard.
  IF app_current_user_id() IS NOT NULL THEN
    IF p_actor IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  IF p_actor IS NULL OR p_target IS NULL OR p_actor = p_target THEN
    RAISE EXCEPTION 'self' USING ERRCODE = '22023';
  END IF;
  IF p_surface IS NULL OR p_surface NOT IN ('chat_actions', 'spec_profile', 'dm_thread', 'call_ended', 'group', 'report', 'blocked_list') THEN
    RAISE EXCEPTION 'bad surface' USING ERRCODE = '22023';
  END IF;
  IF p_undo_seconds IS NULL OR p_undo_seconds < 0 OR p_undo_seconds > 3600 THEN
    RAISE EXCEPTION 'bad undo seconds' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users u
                  WHERE u.id = p_target AND u.status <> 'deleted' AND u.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO public.blocks (blocker_id, blocked_id, surface, undo_until)
  VALUES (p_actor, p_target, p_surface, now() + make_interval(secs => p_undo_seconds))
  ON CONFLICT (blocker_id, blocked_id) WHERE unblocked_at IS NULL DO NOTHING
  RETURNING id, undo_until INTO v_id, v_until;
  IF v_id IS NULL THEN
    v_created := false;
    SELECT b.id, b.undo_until INTO v_id, v_until
      FROM public.blocks b
     WHERE b.blocker_id = p_actor AND b.blocked_id = p_target AND b.unblocked_at IS NULL;
  END IF;
  RETURN QUERY
    SELECT v_id, v_until, v_created,
           coalesce((SELECT array_agg(c.id ORDER BY c.id) FROM public.conversations c
                      WHERE c.user_a = LEAST(p_actor, p_target) AND c.user_b = GREATEST(p_actor, p_target)
                        AND c.state <> 'closed'), '{}'::uuid[]);
END $$;
REVOKE ALL ON FUNCTION block_member(uuid, uuid, text, int) FROM PUBLIC;
COMMENT ON FUNCTION block_member(uuid, uuid, text, int) IS
  'H4 block (MOD-09-API-03): writes the actor''s live block on the target with undo_until = now() + undo_seconds, once per live pair (a repeat returns the live row, created false), and returns the pair''s conversations not closed for the API''s close_conversation() calls. Any existing, not deleted member can be blocked. Refusals: 42501 actor mismatch / member context required, 22023 self / bad surface / bad undo seconds, P0002 not found. Migration 0099 (P-0484, TRX-277); blocked_list added by 0218 (P-0755, TRX-532).';
