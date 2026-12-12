-- 0074 · MOD-08-DB-followup-send-bounds (P-0458; TRX-250): state and column bounds on what a member
-- writes through the MOD-08 member INSERT policies of migration 0071, and a definer write path for
-- the intro message, as ruled by api-coordinator on 12 Dec 2026 (audit H6).
-- Phase: expand. Four policies are replaced by narrower ones of the same name; one function is added.
--
-- 1. messages_send: the sender's participant row is neither read-only (read_only_reason) nor hidden
--    (hidden_at), the conversation is open, and the kind is one a member sends: text, voice, image
--    or date_invite (MOD-13 writes the date invite through MOD-08's message service, in the
--    member's request). system and intro_recap rows are written by definer functions and the
--    worker. The columns a member sets on insert are a column grant in roles/roles.sql; id and
--    created_at, safety_flags and safety_verdict come from their defaults, and edited_at and
--    deleted_at are never set on insert. The grant is on the parent: a row is routed to its
--    partition after the parent's privileges and policies are checked, and app_api holds nothing
--    on a partition (restrict_partition_privileges, 0071).
-- 2. intro_messages_send: the session is live (MOD-08 plan §4.1, 409 conversation_not_live; rule 3:
--    one message, once the intro has started), and media_id, when given, is a voice_intro asset of
--    the sender's own (§4.1 media kinds; an intro message is a text or a voice note).
--    transcript, safety_verdict, kept, delete_after and created_at are not in the member column
--    grant: the moderation worker, decide_intro() and the defaults set them.
-- 3. dm_requests_send: a request is written pending, with no responded_at. status, responded_at,
--    spam_score, is_cross_border and expires_at are not in the member column grant: a member
--    insert takes their defaults (pending, null, null, false, 14 days).
-- 4. message_reactions_add: the reacted message is a message of the conversation given, read
--    through messages_read.
-- 5. send_intro_message(): the intro message write path for the member API and the worker. It
--    runs as definer with the 0007 actor guard, checks what intro_messages_send checks, takes the
--    moderation verdict of the API's safety filter (clean or warned), and sets delete_after from
--    intro.audio_retention_days (default 30), kept false and transcript null. Refusals:
--      42501 'actor mismatch' / 'member context required'  the 0007 actor guard
--      42501 'not a participant'   no such session, or the sender is not one of its pair
--      55000 'intro not live'      the session's status is not live
--      42501 'media not owned'     media_id is not a voice_intro asset of the sender
--      22023 'safety verdict not allowed'  a verdict other than clean or warned
--      23505 (unique_violation, unchanged)  the sender already sent their intro message
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: the member INSERT column grants and the
--     EXECUTE grant of send_intro_message() live there and are taken back on every run.
--   * Every statement is safe to run a second time.

-- ---------------------------------------------------------------------------------------------
-- 1. messages: open conversation, writable participant row, member kinds.
-- ---------------------------------------------------------------------------------------------
DROP POLICY IF EXISTS messages_send ON messages;
CREATE POLICY messages_send ON messages FOR INSERT
  WITH CHECK (sender_id = app_current_user_id()
              AND kind IN ('text', 'voice', 'image', 'date_invite')
              AND EXISTS (SELECT 1 FROM conversation_participants cp
                          WHERE cp.conversation_id = messages.conversation_id AND cp.user_id = app_current_user_id()
                            AND cp.read_only_reason IS NULL
                            AND cp.hidden_at IS NULL)
              AND EXISTS (SELECT 1 FROM conversations c
                          WHERE c.id = messages.conversation_id AND c.state = 'open'));

-- ---------------------------------------------------------------------------------------------
-- 2. intro_messages: a live session of the sender's, and the sender's own voice_intro media.
-- ---------------------------------------------------------------------------------------------
DROP POLICY IF EXISTS intro_messages_send ON intro_messages;
CREATE POLICY intro_messages_send ON intro_messages FOR INSERT
  WITH CHECK (sender_id = app_current_user_id()
              AND EXISTS (SELECT 1 FROM intro_sessions s
                          WHERE s.id = intro_messages.intro_session_id AND app_current_user_id() IN (s.user_a, s.user_b)
                            AND s.status = 'live')
              AND (media_id IS NULL
                   OR EXISTS (SELECT 1 FROM media_assets m
                              WHERE m.id = intro_messages.media_id AND m.user_id = app_current_user_id()
                                AND m.kind = 'voice_intro')));

-- ---------------------------------------------------------------------------------------------
-- 3. dm_requests: written pending.
-- ---------------------------------------------------------------------------------------------
DROP POLICY IF EXISTS dm_requests_send ON dm_requests;
CREATE POLICY dm_requests_send ON dm_requests FOR INSERT
  WITH CHECK (sender_id = app_current_user_id()
              AND status = 'pending'
              AND responded_at IS NULL
              AND EXISTS (SELECT 1 FROM conversations c
                          WHERE c.id = dm_requests.conversation_id
                            AND app_current_user_id() IN (c.user_a, c.user_b)
                            AND dm_requests.recipient_id IN (c.user_a, c.user_b)
                            AND dm_requests.recipient_id <> app_current_user_id()));

-- ---------------------------------------------------------------------------------------------
-- 4. message_reactions: the message belongs to the conversation given.
-- ---------------------------------------------------------------------------------------------
DROP POLICY IF EXISTS message_reactions_add ON message_reactions;
CREATE POLICY message_reactions_add ON message_reactions FOR INSERT
  WITH CHECK (user_id = app_current_user_id()
              AND EXISTS (SELECT 1 FROM conversation_participants cp
                          WHERE cp.conversation_id = message_reactions.conversation_id
                            AND cp.user_id = app_current_user_id())
              AND EXISTS (SELECT 1 FROM messages m
                          WHERE m.conversation_id = message_reactions.conversation_id
                            AND m.id = message_reactions.message_id
                            AND m.created_at = message_reactions.message_created_at));

-- ---------------------------------------------------------------------------------------------
-- 5. send_intro_message(): the definer write path of the intro message.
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
COMMENT ON FUNCTION send_intro_message(uuid, uuid, prompt_answer_kind_t, text, uuid, int, safety_verdict_t) IS 'Writes a member''s one intro message (MOD-08 plan §4.1 POST /v1/intros/{id}/message, rule 3). Definer with the 0007 actor guard; the session must be live, media a voice_intro asset of the sender, the verdict clean or warned; delete_after from intro.audio_retention_days. Refusals: 42501 not a participant / media not owned, 55000 intro not live, 22023 safety verdict not allowed, 23505 already sent. Migration 0074 (TRX-250).';
REVOKE ALL ON FUNCTION send_intro_message(uuid, uuid, prompt_answer_kind_t, text, uuid, int, safety_verdict_t) FROM PUBLIC;
