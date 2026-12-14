-- 0099 · MOD-09-API-03 (P-0484; TRX-277): blocks, as agreed with api-coordinator on 13 Dec 2026.
-- Phase: expand. Four functions are added; no table changes.
--
-- 1. block_member(actor, target, surface, undo_seconds): the member's block (H4). Any member who
--    exists and is not deleted can be blocked, including one who has already blocked the actor (a
--    refusal there would reveal their block). The block is written once per live pair
--    (uq_blocks_active): a repeat returns the live row with created false. undo_until is now() +
--    undo_seconds (block.undo_seconds, read by the API; never the column's 6 s default). Returns
--    the pair's conversations that are not closed, which the API hides or closes through MOD-08's
--    close_conversation() (0091) in the same transaction. 0081's trigger ends the pair's intro.
-- 2. finalize_block(block): the irreversible effects of a block (TRX-004), and the only place they
--    happen: the pair's active match becomes blocked (ended_by the blocker, ended_reason block) and
--    every pair conversation not yet closed is closed as blocked through close_conversation_core()
--    (hidden for both, slots released). It acts only while the block is active and its undo window
--    is over; otherwise, and on any second call, it changes nothing and raises nothing.
--    Callers: unblock_member() below, for a block unblocked from the list after its window, and the
--    worker's deferred close (MOD-09-WRK-02), which calls it rather than writing the effects itself.
--    Lock order, the same as unmatch() and close_conversation() (0091): the block row, then the
--    match row, then each conversation in id order (close_conversation_core() writes the
--    conversation, then its participants).
--    Grant: app_worker only. A member reaches it only through unblock_member(), which runs as
--    definer; a member granted it could finalize early. The 0007 guard still applies: in a member
--    context the actor must be the block's blocker.
-- 3. unblock_member(actor, block, rematch_hours): H4 Undo and H5 unblock. Inside the window the
--    block ends as undo_toast and nothing else is written (the API then calls unhide_conversation()
--    for the returned conversations). After the window, finalize_block() runs first while the block
--    is still active, then the block ends as blocked_list and pair_cooldowns gets reason unblocked
--    in both directions until now() + rematch_hours (block.rematch_hours; an existing later date is
--    kept). Already unblocked: nothing changes, and the stored unblock_via is returned.
-- 4. list_my_blocks(actor, before_created, before_id, limit): H5's blocked list, the actor's live
--    blocks newest first, by keyset. A definer, because profiles_read hides the blocked member's
--    profile from the blocker. The main photo is given (id and variants, for the API's signed URL)
--    only while its asset is active and not deleted. A member deleted since the block gives no
--    nickname and no photo, and the row stays on the list so it can still be unblocked.
--
-- Every function is SECURITY DEFINER with the 0007 actor guard (see 0007's header): in a member
-- context the actor must be the context's member; with no member context only a login that is a
-- member of the owning role or bypasses row-level security may call.
--
-- Refusals
--   42501 actor mismatch / member context required
--   22023 self              block_member() on oneself
--   22023 bad surface       not one of blocks.surface's values
--   22023 bad undo seconds  outside 0-3600
--   22023 bad rematch hours outside 0-8760
--   22023 bad limit         outside 1-100, or a cursor with one of its two parts
--   P0002 not found         block_member(): no such member, or deleted; unblock_member(): no such
--                           block, or not the actor's (one answer for both)
--
-- Run notes
--   * Grants are in roles/roles.sql: block_member, unblock_member and list_my_blocks to app_api;
--     finalize_block to app_worker.
--   * Every statement is safe to run a second time.

-- ---------------------------------------------------------------------------------------------
-- 1. block_member()
-- ---------------------------------------------------------------------------------------------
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
  IF p_surface IS NULL OR p_surface NOT IN ('chat_actions', 'spec_profile', 'dm_thread', 'call_ended', 'group', 'report') THEN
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
  'H4 block (MOD-09-API-03): writes the actor''s live block on the target with undo_until = now() + undo_seconds, once per live pair (a repeat returns the live row, created false), and returns the pair''s conversations not closed for the API''s close_conversation() calls. Any existing, not deleted member can be blocked. Refusals: 42501 actor mismatch / member context required, 22023 self / bad surface / bad undo seconds, P0002 not found. Migration 0099 (P-0484, TRX-277).';

-- ---------------------------------------------------------------------------------------------
-- 2. finalize_block()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION finalize_block(p_block uuid)
RETURNS TABLE (o_match_blocked boolean, o_closed int)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_block public.blocks%ROWTYPE;
  v_match uuid;
  v_conv uuid;
  v_closed int := 0;
BEGIN
  -- 0007 actor guard; in a member context (through unblock_member()) the actor is the blocker.
  IF app_current_user_id() IS NULL
     AND NOT (pg_has_role(session_user, current_user, 'MEMBER')
              OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  -- Lock order: the block, the match, then each conversation in id order.
  SELECT * INTO v_block FROM public.blocks WHERE id = p_block FOR UPDATE;
  IF NOT FOUND OR v_block.unblocked_at IS NOT NULL OR v_block.undo_until > now() THEN
    RETURN QUERY SELECT false, 0;
    RETURN;
  END IF;
  IF app_current_user_id() IS NOT NULL AND app_current_user_id() IS DISTINCT FROM v_block.blocker_id THEN
    RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
  END IF;
  SELECT m.id INTO v_match FROM public.matches m
   WHERE m.user_a = LEAST(v_block.blocker_id, v_block.blocked_id)
     AND m.user_b = GREATEST(v_block.blocker_id, v_block.blocked_id)
     AND m.status = 'active'
   ORDER BY m.id
   LIMIT 1
     FOR UPDATE;
  IF v_match IS NOT NULL THEN
    UPDATE public.matches
       SET status = 'blocked', ended_at = now(), ended_by = v_block.blocker_id, ended_reason = 'block',
           updated_at = now()
     WHERE id = v_match;
  END IF;
  FOR v_conv IN
    SELECT c.id FROM public.conversations c
     WHERE c.user_a = LEAST(v_block.blocker_id, v_block.blocked_id)
       AND c.user_b = GREATEST(v_block.blocker_id, v_block.blocked_id)
       AND c.state <> 'closed'
     ORDER BY c.id
       FOR UPDATE
  LOOP
    IF public.close_conversation_core(v_conv, 'blocked') THEN
      v_closed := v_closed + 1;
    END IF;
  END LOOP;
  RETURN QUERY SELECT v_match IS NOT NULL, v_closed;
END $$;
REVOKE ALL ON FUNCTION finalize_block(uuid) FROM PUBLIC;
COMMENT ON FUNCTION finalize_block(uuid) IS
  'The irreversible effects of a block, and the only place they happen (TRX-004): the pair''s active match becomes blocked and every pair conversation not closed is closed as blocked through close_conversation_core(). Acts only while the block is active and past undo_until; otherwise, and on a second call, changes nothing and raises nothing. Lock order: block, match, conversations by id. Called by unblock_member() and by the worker''s deferred close (MOD-09-WRK-02). Returns whether a match was ended and how many conversations this call closed. Migration 0099 (P-0484, TRX-277).';

-- ---------------------------------------------------------------------------------------------
-- 3. unblock_member()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION unblock_member(p_actor uuid, p_block uuid, p_rematch_hours int)
RETURNS TABLE (o_changed boolean, o_via text, o_user_a uuid, o_user_b uuid, o_conversation_ids uuid[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_block public.blocks%ROWTYPE;
  v_changed boolean := true;
  v_via text;
  v_a uuid;
  v_b uuid;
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
  IF p_rematch_hours IS NULL OR p_rematch_hours < 0 OR p_rematch_hours > 8760 THEN
    RAISE EXCEPTION 'bad rematch hours' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_block FROM public.blocks WHERE id = p_block FOR UPDATE;
  IF NOT FOUND OR v_block.blocker_id IS DISTINCT FROM p_actor THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  v_a := LEAST(v_block.blocker_id, v_block.blocked_id);
  v_b := GREATEST(v_block.blocker_id, v_block.blocked_id);
  IF v_block.unblocked_at IS NOT NULL THEN
    v_changed := false;
    v_via := v_block.unblock_via;
  ELSIF v_block.undo_until > now() THEN
    v_via := 'undo_toast';
    UPDATE public.blocks SET unblocked_at = now(), unblock_via = v_via WHERE id = p_block;
  ELSE
    -- The irreversible effects first, while the block is still active.
    PERFORM public.finalize_block(p_block);
    v_via := 'blocked_list';
    UPDATE public.blocks SET unblocked_at = now(), unblock_via = v_via WHERE id = p_block;
    INSERT INTO public.pair_cooldowns (user_id, other_id, reason, until) VALUES
      (v_block.blocker_id, v_block.blocked_id, 'unblocked', now() + make_interval(hours => p_rematch_hours)),
      (v_block.blocked_id, v_block.blocker_id, 'unblocked', now() + make_interval(hours => p_rematch_hours))
    ON CONFLICT (user_id, other_id, reason) DO UPDATE SET until = GREATEST(pair_cooldowns.until, EXCLUDED.until);
  END IF;
  RETURN QUERY
    SELECT v_changed, v_via, v_a, v_b,
           coalesce((SELECT array_agg(c.id ORDER BY c.id) FROM public.conversations c
                      WHERE c.user_a = v_a AND c.user_b = v_b AND c.state <> 'closed'), '{}'::uuid[]);
END $$;
REVOKE ALL ON FUNCTION unblock_member(uuid, uuid, int) FROM PUBLIC;
COMMENT ON FUNCTION unblock_member(uuid, uuid, int) IS
  'H4 Undo and H5 unblock (MOD-09-API-03): inside the undo window the block ends as undo_toast and nothing else is written; after it, finalize_block() runs first, the block ends as blocked_list and pair_cooldowns gets unblocked both ways until now() + rematch_hours (a later date is kept). Already unblocked: unchanged, the stored unblock_via returned. Returns the pair and its conversations not closed. Refusals: 42501 actor mismatch / member context required, 22023 bad rematch hours, P0002 not found (no such block, or not the actor''s). Migration 0099 (P-0484, TRX-277).';

-- ---------------------------------------------------------------------------------------------
-- 4. list_my_blocks()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION list_my_blocks(p_actor uuid, p_before_created timestamptz, p_before_id uuid, p_limit int)
RETURNS TABLE (o_block_id uuid, o_user_id uuid, o_created_at timestamptz, o_undo_until timestamptz,
               o_nickname text, o_main_photo_media_id uuid, o_main_photo_variants jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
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
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100
     OR (p_before_created IS NULL) <> (p_before_id IS NULL) THEN
    RAISE EXCEPTION 'bad limit' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT b.id, b.blocked_id, b.created_at, b.undo_until,
           CASE WHEN gone THEN NULL ELSE p.nickname END,
           CASE WHEN gone THEN NULL ELSE m.id END,
           CASE WHEN gone THEN NULL ELSE m.variants END
      FROM public.blocks b
      JOIN public.users u ON u.id = b.blocked_id
      CROSS JOIN LATERAL (SELECT (u.status = 'deleted' OR u.deleted_at IS NOT NULL) AS gone) g
      LEFT JOIN public.profiles p ON p.user_id = b.blocked_id
      LEFT JOIN public.profile_media pm ON pm.user_id = b.blocked_id AND pm.is_main
      LEFT JOIN public.media_assets m ON m.id = pm.media_id AND m.user_id = b.blocked_id
                                     AND m.status = 'active' AND m.deleted_at IS NULL
     WHERE b.blocker_id = p_actor
       AND b.unblocked_at IS NULL
       AND (p_before_created IS NULL OR (b.created_at, b.id) < (p_before_created, p_before_id))
     ORDER BY b.created_at DESC, b.id DESC
     LIMIT p_limit;
END $$;
REVOKE ALL ON FUNCTION list_my_blocks(uuid, timestamptz, uuid, int) FROM PUBLIC;
COMMENT ON FUNCTION list_my_blocks(uuid, timestamptz, uuid, int) IS
  'H5 blocked list (MOD-09-API-03): the actor''s live blocks, newest first, by keyset (created_at, id), with the blocked member''s nickname and main photo; a member deleted since gives neither, and the row stays. Definer because profiles_read hides a blocked pair. Refusals: 42501 actor mismatch / member context required, 22023 bad limit (outside 1-100, or half a cursor). Migration 0099 (P-0484, TRX-277).';
