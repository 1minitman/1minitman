-- 0081 · MOD-08-DB-followup-intro-end-on-unmatch (P-0465; TRX-254): an intro ends when its pair
-- unmatches or one of them blocks the other, and no intro message is written for such a pair, as
-- ruled by api-coordinator on 12 Dec 2026 (raised in review of #442).
-- Phase: expand. Two functions are redefined with their bodies unchanged apart from the lines
-- marked 0081; one trigger function and its trigger are added.
--
-- 1. unmatch(): in the same transaction as the match write, the match's intro session, when it is
--    still waiting, live or ended (waiting for its decision), is expired as intro.expire expires
--    one: status and outcome become expired in one write, so a late decide_intro() returns
--    expired and writes nothing. The match keeps unmatch()'s own writes (unmatched, ended_by the
--    member, the unmatched cooldown); the intro.expire match and conversation writes do not apply.
-- 2. Block: an AFTER INSERT trigger on blocks expires every waiting, live or ended intro session
--    of the pair in the transaction that records the block, whatever path writes the row (member
--    API, worker or admin). TRX-004 defers the irreversible close of the pair (match blocked,
--    conversation closed, purge eligibility) to blocks.undo_until and hides the pair at once; an
--    intro is part of what is hidden, and its timer cannot be held over the undo window, so it
--    ends at the block. The match and conversation are left to the deferred close.
--    The trigger function runs as definer (a member cannot write intro_sessions of the other
--    member); it is not callable on its own, and EXECUTE is closed to PUBLIC.
-- 3. send_intro_message(): two refusals after the participant check:
--      55000 'intro not live'  the session's match is not active (as a session that is not live)
--      42501 'blocked'         either member has an active block on the other (is_blocked_pair);
--                              an internal code for logs and tests: the typed wrapper maps it to
--                              the not-live refusal, so a sender never learns of a block.
--    is_blocked_pair() checks its caller (0071); here the member context is the sender, one of the
--    pair, and the worker calls with no context and BYPASSRLS, so the check passes for both.
--
-- Run notes
--   * No grant changes: CREATE OR REPLACE keeps the EXECUTE grants of roles/roles.sql.
--   * Every statement is safe to run a second time.

-- ---------------------------------------------------------------------------------------------
-- 1. unmatch(): the 0007 body; the intro session is expired with the match.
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
  UPDATE conversations SET state = 'closed', closed_at = now(), closed_reason = 'unmatched'
   WHERE match_id = p_match AND state <> 'closed';
  INSERT INTO pair_cooldowns (user_id, other_id, reason, until) VALUES
    (m.user_a, m.user_b, 'unmatched', now() + make_interval(days => config_int('unmatch.cooldown_days', 30))),   -- v3.4 M19 T-7 admin-tunable
    (m.user_b, m.user_a, 'unmatched', now() + make_interval(days => config_int('unmatch.cooldown_days', 30)))
  ON CONFLICT (user_id, other_id, reason) DO UPDATE SET until = EXCLUDED.until;
END $$;
REVOKE EXECUTE ON FUNCTION unmatch(uuid, uuid) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 2. Block: the pair's open intro sessions expire when the block is recorded.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION expire_intros_on_block() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE intro_sessions SET status = 'expired', outcome = 'expired', updated_at = now()
   WHERE user_a = LEAST(NEW.blocker_id, NEW.blocked_id)
     AND user_b = GREATEST(NEW.blocker_id, NEW.blocked_id)
     AND status IN ('waiting', 'live', 'ended');
  RETURN NULL;
END $$;
REVOKE EXECUTE ON FUNCTION expire_intros_on_block() FROM PUBLIC;
COMMENT ON FUNCTION expire_intros_on_block() IS 'Trigger on blocks: expires the waiting, live or ended intro sessions of the pair in the transaction that records the block (status and outcome expired, as intro.expire writes them). The match and conversation wait for the deferred close after undo_until (TRX-004). Migration 0081 (TRX-254).';

DROP TRIGGER IF EXISTS trg_blocks_expire_intros ON blocks;
CREATE TRIGGER trg_blocks_expire_intros AFTER INSERT ON blocks
  FOR EACH ROW WHEN (NEW.unblocked_at IS NULL) EXECUTE FUNCTION expire_intros_on_block();

-- ---------------------------------------------------------------------------------------------
-- 3. send_intro_message(): the 0074 body; refused when the match is not active or the pair blocked.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION send_intro_message(p_session uuid, p_sender uuid, p_kind prompt_answer_kind_t,
                                              p_body text, p_media_id uuid, p_duration_ms int,
                                              p_safety_verdict safety_verdict_t)
RETURNS intro_messages LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE s intro_sessions%ROWTYPE; r intro_messages%ROWTYPE;
BEGIN
  -- 0007 actor guard (see the header of 0007).
  IF app_current_user_id() IS NOT NULL THEN
    IF p_sender IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  -- FOR SHARE: the session cannot leave live (intro.expire, decide_intro) before this commits.
  SELECT * INTO s FROM intro_sessions WHERE id = p_session FOR SHARE;
  IF NOT FOUND OR p_sender NOT IN (s.user_a, s.user_b) THEN
    RAISE EXCEPTION 'not a participant' USING ERRCODE = '42501';
  END IF;
  -- 0081: the match must be active, and the pair not blocked (TRX-254).
  IF NOT EXISTS (SELECT 1 FROM matches mt WHERE mt.id = s.match_id AND mt.status = 'active') THEN
    RAISE EXCEPTION 'intro not live' USING ERRCODE = '55000';
  END IF;
  IF is_blocked_pair(s.user_a, s.user_b) THEN
    RAISE EXCEPTION 'blocked' USING ERRCODE = '42501';
  END IF;
  IF s.status <> 'live' THEN
    RAISE EXCEPTION 'intro not live' USING ERRCODE = '55000';
  END IF;
  IF p_media_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM media_assets m
                                            WHERE m.id = p_media_id AND m.user_id = p_sender
                                              AND m.kind = 'voice_intro') THEN
    RAISE EXCEPTION 'media not owned' USING ERRCODE = '42501';
  END IF;
  IF p_safety_verdict IS NULL OR p_safety_verdict NOT IN ('clean', 'warned') THEN
    RAISE EXCEPTION 'safety verdict not allowed' USING ERRCODE = '22023';
  END IF;
  INSERT INTO intro_messages (intro_session_id, sender_id, kind, body, media_id, duration_ms,
                              transcript, safety_verdict, kept, delete_after)
  VALUES (p_session, p_sender, p_kind, p_body, p_media_id, p_duration_ms,
          NULL, p_safety_verdict, false,
          now() + make_interval(days => config_int('intro.audio_retention_days', 30)))
  RETURNING * INTO r;
  RETURN r;
END $$;
COMMENT ON FUNCTION send_intro_message(uuid, uuid, prompt_answer_kind_t, text, uuid, int, safety_verdict_t) IS 'Writes a member''s one intro message (MOD-08 plan §4.1 POST /v1/intros/{id}/message, rule 3). Definer with the 0007 actor guard; the session must be live and its match active, the pair not blocked, media a voice_intro asset of the sender, the verdict clean or warned; delete_after from intro.audio_retention_days. Refusals: 42501 not a participant / blocked / media not owned, 55000 intro not live (session not live or match not active), 22023 safety verdict not allowed, 23505 already sent. Migrations 0074 (TRX-250), 0081 (TRX-254).';
REVOKE ALL ON FUNCTION send_intro_message(uuid, uuid, prompt_answer_kind_t, text, uuid, int, safety_verdict_t) FROM PUBLIC;
