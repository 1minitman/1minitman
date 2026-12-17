-- 0091 · MOD-08-API-09 (P-0453; TRX-266): one close path for a conversation (unmatch, block,
-- decline), as agreed with api-coordinator on 13 Dec 2026.
-- Phase: expand. Three functions are added; unmatch() (0081) and decline_dm_request() (0089) are
-- redefined with their bodies unchanged apart from the lines marked 0091.
--
-- 1. close_conversation_core(conversation, reason): the one close. In one statement order it
--    closes the conversation with its reason (state closed, closed_at, closed_reason; a
--    conversation already closed keeps its first reason and time), hides it for both
--    participants (hidden_at, where not yet set) and releases both slots (holds_slot false,
--    slot_acquired_at null). Returns true when this call closed it. It has no actor guard and no
--    EXECUTE grant: only the definers below call it, inside their own transaction.
-- 2. close_conversation(conversation, reason, actor): the guarded entry point for MOD-09 (block)
--    and the worker. 0007 actor guard. A member may close only with reason 'blocked', only a
--    conversation of theirs, and only while their own block on the other member is active. The
--    worker and admin logins (no member context) may give any closed reason; 'blocked' still
--    needs the actor's active block, so a finalise that runs after an Undo closes nothing.
--    TRX-004: while that block is inside its undo window (undo_until > now()), the conversation
--    is only hidden for both members and stays open; the close runs on a later call (MOD-09's
--    deferred close, MOD-09-WRK-02). Returns the pair and whether this call closed it.
--      42501 actor mismatch / member context required / not a participant / reason not allowed
--      P0002 not found       no such conversation
--      55000 not blocked     reason 'blocked' without the actor's active block
--      22023 bad reason      not one of conversations.closed_reason's values
-- 3. unhide_conversation(conversation, actor): Undo inside the window (TRX-004). Clears hidden_at
--    for both participants of a conversation that is still open, and only when the pair has no
--    active block. Same guard; a member must be a participant, and their own latest block on the
--    other must have been undone from the toast (unblock_via 'undo_toast'): an unblock from the
--    blocked list does not bring a conversation back. Returns true when a row changed.
-- 4. unmatch(): 0081's body; the conversation update becomes close_conversation_core() for each
--    of the match's conversations, in the same transaction as the match write and 0081's intro
--    expiry, so neither happens without the other.
-- 5. decline_dm_request(): 0089's body; the conversation update becomes close_conversation_core().
--
-- The blocks trigger of 0081 (trg_blocks_expire_intros) is left as it is.
--
-- Run notes
--   * Grants are in roles/roles.sql: close_conversation and unhide_conversation to app_api and
--     app_worker; close_conversation_core to nobody. CREATE OR REPLACE keeps the grants of
--     unmatch() and decline_dm_request().
--   * Every statement is safe to run a second time.

-- ---------------------------------------------------------------------------------------------
-- 1. close_conversation_core(): the one close, no guard, no grant.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION close_conversation_core(p_conversation uuid, p_reason text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_closed boolean;
BEGIN
  UPDATE public.conversations
     SET state = 'closed', closed_at = now(), closed_reason = p_reason, updated_at = now()
   WHERE id = p_conversation AND state <> 'closed';
  v_closed := FOUND;
  UPDATE public.conversation_participants
     SET hidden_at = COALESCE(hidden_at, now()), holds_slot = false, slot_acquired_at = NULL
   WHERE conversation_id = p_conversation
     AND (hidden_at IS NULL OR holds_slot);
  RETURN v_closed;
END $$;
REVOKE ALL ON FUNCTION close_conversation_core(uuid, text) FROM PUBLIC;
COMMENT ON FUNCTION close_conversation_core(uuid, text) IS
  'The one conversation close (unmatch, block, decline): closed with its reason (a closed conversation keeps its first), hidden for both participants, both slots released. Returns true when this call closed it. No guard and no grant: called only by close_conversation(), unmatch() and decline_dm_request(). Migration 0091 (P-0453, TRX-266).';

-- ---------------------------------------------------------------------------------------------
-- 2. close_conversation(): guarded, for MOD-09's block and the worker.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION close_conversation(p_conversation uuid, p_reason text, p_actor uuid)
RETURNS TABLE (o_user_a uuid, o_user_b uuid, o_closed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_conv public.conversations%ROWTYPE; v_member boolean; v_other uuid; v_block public.blocks%ROWTYPE;
BEGIN
  -- 0007 actor guard.
  v_member := app_current_user_id() IS NOT NULL;
  IF v_member THEN
    IF p_actor IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  IF p_reason IS NULL OR p_reason NOT IN ('unmatched', 'blocked', 'account_deleted', 'moderation', 'declined', 'expired') THEN
    RAISE EXCEPTION 'bad reason' USING ERRCODE = '22023';
  END IF;
  IF v_member AND p_reason <> 'blocked' THEN
    RAISE EXCEPTION 'reason not allowed' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_conv FROM public.conversations WHERE id = p_conversation FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_member AND p_actor NOT IN (v_conv.user_a, v_conv.user_b) THEN
    RAISE EXCEPTION 'not a participant' USING ERRCODE = '42501';
  END IF;
  IF p_reason = 'blocked' THEN
    v_other := CASE WHEN p_actor = v_conv.user_a THEN v_conv.user_b
                    WHEN p_actor = v_conv.user_b THEN v_conv.user_a END;
    SELECT * INTO v_block FROM public.blocks b
     WHERE b.blocker_id = p_actor AND b.blocked_id = v_other AND b.unblocked_at IS NULL;
    IF v_other IS NULL OR NOT FOUND THEN
      RAISE EXCEPTION 'not blocked' USING ERRCODE = '55000';
    END IF;
    -- TRX-004: inside the undo window the pair is hidden at once and the conversation stays open.
    IF v_block.undo_until > now() THEN
      UPDATE public.conversation_participants SET hidden_at = now()
       WHERE conversation_id = p_conversation AND hidden_at IS NULL;
      RETURN QUERY SELECT v_conv.user_a, v_conv.user_b, false;
      RETURN;
    END IF;
  END IF;
  RETURN QUERY SELECT v_conv.user_a, v_conv.user_b, public.close_conversation_core(p_conversation, p_reason);
END $$;
REVOKE ALL ON FUNCTION close_conversation(uuid, text, uuid) FROM PUBLIC;
COMMENT ON FUNCTION close_conversation(uuid, text, uuid) IS
  'MOD-08 closeConversation for MOD-09 and the worker: closes through close_conversation_core(). A member closes only their own conversation, only as blocked, only while their block is active; inside the block''s undo window the pair is only hidden (TRX-004). No member context: any closed reason; blocked still needs the actor''s active block. Returns the pair and whether this call closed it. Refusals: 42501 actor mismatch / member context required / not a participant / reason not allowed, P0002 not found, 55000 not blocked, 22023 bad reason. Migration 0091 (P-0453, TRX-266).';

-- ---------------------------------------------------------------------------------------------
-- 3. unhide_conversation(): Undo inside the window.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION unhide_conversation(p_conversation uuid, p_actor uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_conv public.conversations%ROWTYPE;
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
  SELECT * INTO v_conv FROM public.conversations WHERE id = p_conversation FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF app_current_user_id() IS NOT NULL AND p_actor NOT IN (v_conv.user_a, v_conv.user_b) THEN
    RAISE EXCEPTION 'not a participant' USING ERRCODE = '42501';
  END IF;
  IF v_conv.state = 'closed' OR public.is_blocked_pair(v_conv.user_a, v_conv.user_b) THEN
    RETURN false;
  END IF;
  -- A member's Undo: their own latest block on the other was undone from the toast (an unblock
  -- from the blocked list after the window does not bring the conversation back).
  IF app_current_user_id() IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM (SELECT b.unblock_via FROM public.blocks b
                       WHERE b.blocker_id = p_actor
                         AND b.blocked_id = CASE WHEN p_actor = v_conv.user_a THEN v_conv.user_b ELSE v_conv.user_a END
                       ORDER BY b.created_at DESC LIMIT 1) last
        WHERE last.unblock_via = 'undo_toast') THEN
    RETURN false;
  END IF;
  UPDATE public.conversation_participants SET hidden_at = NULL
   WHERE conversation_id = p_conversation AND hidden_at IS NOT NULL;
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION unhide_conversation(uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION unhide_conversation(uuid, uuid) IS
  'Block Undo inside the window (TRX-004): shows an open conversation to both members again when the pair has no active block. A closed conversation stays hidden. Definer with the 0007 actor guard; a member must be a participant. Returns true when a row changed. Migration 0091 (P-0453, TRX-266).';

-- ---------------------------------------------------------------------------------------------
-- 4. unmatch(): the 0081 body; the conversation is closed through close_conversation_core().
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION unmatch(p_match uuid, p_user uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE m matches%ROWTYPE;
BEGIN
  -- 0007 actor guard (see the file header).
  IF app_current_user_id() IS NOT NULL THEN
    IF p_user IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO m FROM matches WHERE id = p_match FOR UPDATE;
  IF NOT FOUND OR p_user NOT IN (m.user_a, m.user_b) THEN
    RAISE EXCEPTION 'not a participant' USING ERRCODE = '42501';
  END IF;
  IF m.status <> 'active' THEN RETURN; END IF;
  UPDATE matches SET status = 'unmatched', ended_at = now(), ended_by = p_user, ended_reason = 'unmatch' WHERE id = p_match;
  -- 0081: the intro ends with the match, as intro.expire expires it (TRX-254).
  UPDATE intro_sessions SET status = 'expired', outcome = 'expired', updated_at = now()
   WHERE match_id = p_match AND status IN ('waiting', 'live', 'ended');
  -- 0091: closed, hidden for both and slots released through the one close (TRX-266).
  PERFORM public.close_conversation_core(c.id, 'unmatched')
     FROM public.conversations c WHERE c.match_id = p_match;
  INSERT INTO pair_cooldowns (user_id, other_id, reason, until) VALUES
    (m.user_a, m.user_b, 'unmatched', now() + make_interval(days => config_int('unmatch.cooldown_days', 30))),   -- v3.4 M19 T-7 admin-tunable
    (m.user_b, m.user_a, 'unmatched', now() + make_interval(days => config_int('unmatch.cooldown_days', 30)))
  ON CONFLICT (user_id, other_id, reason) DO UPDATE SET until = EXCLUDED.until;
END $$;
REVOKE EXECUTE ON FUNCTION unmatch(uuid, uuid) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 5. decline_dm_request(): the 0089 body; the conversation is closed through the one close.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION decline_dm_request(p_request uuid, p_user uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_req public.dm_requests%ROWTYPE;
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
  SELECT * INTO v_req FROM public.dm_requests WHERE id = p_request FOR UPDATE;
  IF NOT FOUND OR v_req.recipient_id IS DISTINCT FROM p_user THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_req.status NOT IN ('pending', 'filtered') OR v_req.expires_at <= now()
     OR public.is_blocked_pair(v_req.sender_id, v_req.recipient_id) THEN
    RAISE EXCEPTION 'not pending' USING ERRCODE = '55000';
  END IF;
  UPDATE public.dm_requests SET status = 'declined', responded_at = now() WHERE id = p_request;
  -- 0091: closed, hidden for both and slots released through the one close (TRX-266).
  PERFORM public.close_conversation_core(v_req.conversation_id, 'declined');
  RETURN v_req.conversation_id;
END $$;
COMMENT ON FUNCTION decline_dm_request(uuid, uuid) IS
  'H7 decline: the recipient declines; the conversation closes declined through close_conversation_core() (hidden for both, slots released). Pending or filtered only; a block answers as not pending. Definer with the 0007 actor guard. Migrations 0089 (P-0452, TRX-264), 0091 (P-0453, TRX-266).';
REVOKE ALL ON FUNCTION decline_dm_request(uuid, uuid) FROM PUBLIC;
