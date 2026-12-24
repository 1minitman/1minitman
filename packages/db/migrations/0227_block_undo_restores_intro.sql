-- 0227 · MOD-08 / MOD-09 follow-up: a block's Undo restores the pair's intro (P-0808; TRX-583;
-- closes GAP-MOD08-27), as ruled by api-coordinator on 21 Dec 2026. Phase: expand; function body
-- only.
--
-- A block expires the pair's waiting, live or ended intro sessions at once (0081's trigger), while
-- the match stays `active` until the deferred close after `undo_until` (TRX-004). Until now an Undo
-- inside the window (H4, `undo_toast`) only ended the block, so the match stayed `active` with an
-- `expired` intro: no intro could start and `intro.expire` never ended the match.
--
-- unblock_member()'s Undo now puts back the state before the block, with no extension:
--   * The sessions the block expired are the pair's sessions of the active match with status and
--     outcome `expired` and `updated_at` at or after the block (0081 writes exactly that).
--   * Not started (`started_at` NULL): back to `waiting` while both the session's `expires_at` and
--     the match's `intro_expires_at` are in the future.
--   * Started (live, or ended and waiting for the decisions): back to `ended`, its messages kept,
--     while its decision deadline (`decide_by`, else `ends_at` + `intro.decision_window_hours`, as
--     0079 sets it) is in the future.
--   * Otherwise the window has passed: the match ends `intro_expired` by the system, with no
--     cooldown, and an open conversation of the match closes `expired`, as `intro.expire` does
--     (packages/db messaging-expiry.ts). The session stays `expired`.
--   * A restored session's `decided_announced_at` is cleared, so a later expiry is announced. An
--     expiry already announced during the window is not withdrawn: the other member may hold a
--     stale `expired` intro until their next refetch (GAP-MOD08-59, accepted, non-blocking).
-- After the window (H5, `blocked_list`) nothing changes: finalize_block() has already ended the
-- match as `blocked`.
--
-- Run notes
--   * CREATE OR REPLACE with the same signature; the grant (roles/roles.sql, app_api) is kept.

CREATE OR REPLACE FUNCTION unblock_member(p_actor uuid, p_block uuid, p_rematch_hours int)
RETURNS TABLE (o_changed boolean, o_via text, o_user_a uuid, o_user_b uuid, o_conversation_ids uuid[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_block public.blocks%ROWTYPE;
  v_changed boolean := true;
  v_via text;
  v_a uuid;
  v_b uuid;
  v_match public.matches%ROWTYPE;
  v_session public.intro_sessions%ROWTYPE;
  v_decide timestamptz;
  v_end_match boolean := false;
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
    -- 0227 (GAP-MOD08-27): the state before the block. Lock order as finalize_block(): block, match.
    SELECT * INTO v_match FROM public.matches m
     WHERE m.user_a = v_a AND m.user_b = v_b AND m.status = 'active'
     ORDER BY m.id
     LIMIT 1
       FOR UPDATE;
    IF FOUND THEN
      FOR v_session IN
        SELECT * FROM public.intro_sessions s
         WHERE s.match_id = v_match.id AND s.status = 'expired' AND s.outcome = 'expired'
           AND s.updated_at >= v_block.created_at
         ORDER BY s.id
           FOR UPDATE
      LOOP
        IF v_session.started_at IS NULL THEN
          IF v_session.expires_at > now() AND v_match.intro_expires_at > now() THEN
            UPDATE public.intro_sessions
               SET status = 'waiting', outcome = NULL, decided_announced_at = NULL, updated_at = now()
             WHERE id = v_session.id;
          ELSE
            v_end_match := true;
          END IF;
        ELSE
          v_decide := COALESCE(
            v_session.decide_by,
            v_session.ends_at + make_interval(hours => config_int('intro.decision_window_hours', 24)));
          IF v_decide IS NOT NULL AND v_decide > now() THEN
            UPDATE public.intro_sessions
               SET status = 'ended', outcome = NULL, decide_by = v_decide,
                   decided_announced_at = NULL, updated_at = now()
             WHERE id = v_session.id;
          ELSE
            v_end_match := true;
          END IF;
        END IF;
      END LOOP;
      IF v_end_match THEN
        -- As intro.expire ends a lapsed intro (messaging-expiry.ts): by the system, no cooldown.
        UPDATE public.matches
           SET status = 'intro_expired', ended_at = now(), ended_reason = 'intro_expired',
               updated_at = now()
         WHERE id = v_match.id AND status = 'active';
        UPDATE public.conversations
           SET state = 'closed', closed_at = now(), closed_reason = 'expired', updated_at = now()
         WHERE match_id = v_match.id AND state <> 'closed';
      END IF;
    END IF;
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
  'H4 Undo and H5 unblock (MOD-09-API-03): inside the undo window the block ends as undo_toast and the pair''s intro is put back as it was before the block (0227, GAP-MOD08-27): an unstarted intro returns to waiting while its window lasts, a started one to ended while its decision deadline lasts, and otherwise the match ends intro_expired with no cooldown, as intro.expire does; no window is extended. After the window, finalize_block() runs first, the block ends as blocked_list and pair_cooldowns gets unblocked both ways until now() + rematch_hours (a later date is kept). Already unblocked: unchanged, the stored unblock_via returned. Returns the pair and its conversations not closed. Refusals: 42501 actor mismatch / member context required, 22023 bad rematch hours, P0002 not found (no such block, or not the actor''s). Migrations 0099 (P-0484, TRX-277), 0227 (P-0808, TRX-583).';
