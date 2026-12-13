-- 0085 · MOD-08-API-04 (P-0448; TRX-258; coordinator 12 Dec 2026): skipping the 1-Minute Intro.
--
-- `skip_intro()` is the member write for `POST /v1/intros/{id}/skip` (plan §4.3 rule 10, D5): the
-- skipper goes straight to chat. Beside `open_intro()` and `decide_intro()`:
--   * the 0007 actor guard; a non-participant is refused 42501, as in decide_intro();
--   * `blocked` when either member has blocked the other, `match_ended` when the match is no
--     longer active, `expired` for an expired intro, one still waiting past `expires_at` or one
--     past `decide_by` (the API answers all three 404, as an intro no longer there; a block reads
--     like an ended match); `already_decided` for a decided intro or a pair that already has a
--     live thread (`uq_conv_live_pair`); the API answers 409;
--   * otherwise the match conversation is opened (`opened_via = 'skip_intro'`) with both
--     participant rows, and the skipper takes a slot through acquire_conversation_slot() (0084)
--     with `p_limit`, the skipper's `chat.open_conversations` (null: unlimited). At the limit
--     that raises 53400 'conversation limit' and nothing is written: the skip is refused up front
--     (coordinator). The other member takes a slot on their first reply, through send_message();
--   * the intro is settled: `status = 'decided'`, `outcome = 'skipped_to_chat'`, `skipped_by`,
--     `decided_at`; its messages are kept, as on both keep.
-- The API checks `chat.skip_intro` (Premium and Gold) before calling. The EXECUTE grant to
-- app_api is in roles/roles.sql, with the other member functions.
--
-- Run notes
--   * Needs 0084 (acquire_conversation_slot). Run `pnpm db:roles` after this file for the grant.
--   * Safe to run a second time (CREATE OR REPLACE).

CREATE OR REPLACE FUNCTION skip_intro(p_session uuid, p_user uuid, p_limit int)
RETURNS TABLE (outcome text, conversation_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE s intro_sessions%ROWTYPE; v_cid uuid;
BEGIN
  -- 0007 actor guard (see the header of 0007).
  IF app_current_user_id() IS NOT NULL THEN
    IF p_user IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO s FROM intro_sessions WHERE id = p_session FOR UPDATE;
  IF NOT FOUND OR p_user NOT IN (s.user_a, s.user_b) THEN
    RAISE EXCEPTION 'not a participant' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM blocks b WHERE b.unblocked_at IS NULL
             AND ((b.blocker_id = s.user_a AND b.blocked_id = s.user_b)
                  OR (b.blocker_id = s.user_b AND b.blocked_id = s.user_a))) THEN
    RETURN QUERY SELECT 'blocked'::text, NULL::uuid; RETURN;
  END IF;
  IF s.status = 'decided' THEN
    RETURN QUERY SELECT 'already_decided'::text, NULL::uuid; RETURN;
  END IF;
  IF s.status = 'expired'
     OR (s.status = 'waiting' AND s.expires_at <= now())
     OR (s.decide_by IS NOT NULL AND s.decide_by <= now()) THEN
    RETURN QUERY SELECT 'expired'::text, NULL::uuid; RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM matches m WHERE m.id = s.match_id AND m.status = 'active') THEN
    RETURN QUERY SELECT 'match_ended'::text, NULL::uuid; RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM conversations c
              WHERE c.user_a = s.user_a AND c.user_b = s.user_b AND c.state <> 'closed') THEN
    RETURN QUERY SELECT 'already_decided'::text, NULL::uuid; RETURN;
  END IF;

  INSERT INTO conversations (kind, user_a, user_b, match_id, intro_session_id, state, opened_via)
  VALUES ('match', s.user_a, s.user_b, s.match_id, s.id, 'open', 'skip_intro')
  RETURNING id INTO v_cid;
  INSERT INTO conversation_participants (conversation_id, user_id) VALUES (v_cid, s.user_a), (v_cid, s.user_b);
  -- At the limit this raises 53400 and the whole skip is undone.
  PERFORM acquire_conversation_slot(v_cid, p_user, p_limit);
  UPDATE intro_messages SET kept = true WHERE intro_session_id = p_session;
  UPDATE intro_sessions SET status = 'decided', outcome = 'skipped_to_chat', skipped_by = p_user,
         decided_at = now()
   WHERE id = p_session;
  RETURN QUERY SELECT 'skipped_to_chat'::text, v_cid;
END $$;
REVOKE ALL ON FUNCTION skip_intro(uuid, uuid, int) FROM PUBLIC;
COMMENT ON FUNCTION skip_intro(uuid, uuid, int) IS 'The member''s intro skip (migration 0085, TRX-258): opens the match conversation and takes the skipper''s slot (53400 at p_limit), or says why not.';
