-- 0084 · MOD-08-API-06 (P-0450; TRX-257; GAP-MOD08-22, GAP-MOD08-01, GAP-MOD08-08): the chat
-- message write path, as ruled by api-coordinator on 12 Dec 2026. Phase: expand. Three functions are
-- added and three config keys seeded.
--
-- 0. acquire_conversation_slot(conversation, member, limit): the one place a slot is taken
--    (GAP-MOD08-01; coordinator 12 Dec 2026). Under a transaction advisory lock on ('chat.slots',
--    member) it returns false when the member already holds the slot, raises 53400 'conversation
--    limit' when they hold `limit` slots in conversations not closed (null: unlimited), and
--    otherwise sets holds_slot and slot_acquired_at and returns true. Same actor guard; 42501 'not
--    a participant' when the member has no row. send_message() calls it for a first send; the
--    intro skip and decide (P-0448) and the request accept call it too.
-- 1. send_message(): the only write path of a member's chat message (POST /v1/conversations/{id}/
--    messages, rules 8, 13, 14, 20, 22). 0074 bounds a member INSERT to the column defaults, so the
--    safety filter's verdict and flags, the conversation's last-message columns, the other member's
--    unread count and the sender's slot are written here, as definer, with the 0007 actor guard.
--    In one transaction:
--      a. The idempotency key (message_client_ids) goes in first. A key already there returns the
--         original message, replayed, and writes nothing else (rule 22). A concurrent duplicate
--         waits on the key's primary key and then reads the original. A key used before for
--         another conversation is refused.
--      b. The conversation is locked, then re-checked: the sender takes part, the conversation is
--         open, the sender's row is neither read-only nor hidden, the pair is not blocked (rule
--         20). Blocked and not live raise the same error, so nobody learns of a block.
--      c. A send from a member without a slot in the conversation takes one (GAP-MOD08-01: at the
--         limit, sending returns conversation_limit). It is that member's new thread, which a
--         restriction from new conversations refuses (rule 13). p_slot_limit is the sender's
--         `chat.open_conversations` (null: unlimited). The slot is taken by
--         acquire_conversation_slot() (section 0), the one function every slot-taking path calls.
--      d. The reply target is a message of this conversation; attachments are the sender's own,
--         active and approved chat media of the message's kind (chat_voice for voice, chat_image
--         otherwise), at most chat.images_per_message_max images and a voice note of at most
--         chat.voice_max_seconds; an effect is active and the sender's role meets its min_role.
--      e. The message (verdict clean or warned only: a blocked message is never stored, rule 14)
--         and its attachments are written; the conversation's last message, preview (text only,
--         120 characters), last sender and count move; the other member's unread count goes up;
--         an open failure row for the same client id is marked resolved, sent.
--    Refusals (nothing is written):
--      42501 'actor mismatch' / 'member context required'  the 0007 actor guard
--      42501 'not a participant'      no such conversation, or the sender has no row in it
--      55000 'not live'               not open, read-only or hidden for the sender, or blocked
--      53400 'conversation limit'     no slot left (the API's 403 conversation_limit)
--      42501 'restricted'             a new thread while restricted from new conversations
--      22023 'client id reused'       the client id was used for another conversation
--      22023 'safety verdict not allowed' / 'kind not allowed'
--      22023 'reply not found' / 'effect not allowed' / 'media not usable' /
--            'too many images' / 'voice too long'
-- 2. record_message_failure(): the ES6 failure row (rule 15), by sender and client id: a repeat
--    raises retry_count (at most 20) and takes the latest reason. body_hash is the SHA-256 of the
--    body, never the body (GAP-MOD08-29: unsalted, no server key exists). Same actor guard; a
--    conversation, when given, must be one the sender takes part in.
-- 3. Config keys (PLACEHOLDERs, coordinator 12 Dec 2026; GAP-MOD08-08, GAP-MOD08-28):
--    chat.early_message_count 20 (below it a message is checked as an early chat), chat.voice_max_seconds 60,
--    chat.images_per_message_max 10. Group chat. None is public but the two composer caps.
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: EXECUTE on the three functions is granted there.
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0007 and 0062.
--   * Every statement is safe to run a second time; ON CONFLICT DO NOTHING keeps a value already set.

-- ---------------------------------------------------------------------------------------------
-- 0. acquire_conversation_slot(): the one place a conversation slot is taken.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION acquire_conversation_slot(p_conversation uuid, p_user uuid, p_limit int)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  cp conversation_participants%ROWTYPE;
  v_count int;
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
  -- The member's slots are counted under one lock per member, so two paths racing for the last
  -- slot (two first sends, a send and an accept) cannot both take it.
  PERFORM pg_advisory_xact_lock(hashtext('chat.slots'), hashtext(p_user::text));
  SELECT * INTO cp FROM conversation_participants
   WHERE conversation_id = p_conversation AND user_id = p_user FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not a participant' USING ERRCODE = '42501';
  END IF;
  IF cp.holds_slot THEN
    RETURN false;
  END IF;
  IF p_limit IS NOT NULL THEN
    SELECT count(*) INTO v_count
      FROM conversation_participants s JOIN conversations sc ON sc.id = s.conversation_id
     WHERE s.user_id = p_user AND s.holds_slot AND sc.state <> 'closed';
    IF v_count >= p_limit THEN
      RAISE EXCEPTION 'conversation limit' USING ERRCODE = '53400';
    END IF;
  END IF;
  UPDATE conversation_participants SET holds_slot = true, slot_acquired_at = now()
   WHERE conversation_id = p_conversation AND user_id = p_user;
  RETURN true;
END $$;
COMMENT ON FUNCTION acquire_conversation_slot(uuid, uuid, int) IS
  'Takes a conversation slot for a member (GAP-MOD08-01): true when taken, false when already held; 53400 conversation limit when the member holds p_limit slots in conversations not closed (null: unlimited). Counted under the chat.slots advisory lock per member. Definer with the 0007 actor guard. Callers: send_message() (a slot on first send), and the intro skip and decide (P-0448) and the request accept. Migration 0084 (TRX-257).';
REVOKE ALL ON FUNCTION acquire_conversation_slot(uuid, uuid, int) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 1. send_message()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION send_message(p_conversation uuid, p_sender uuid, p_client_msg_id uuid,
                                        p_kind message_kind_t, p_body text, p_reply_to uuid,
                                        p_effect_key text, p_media uuid[],
                                        p_safety_verdict safety_verdict_t, p_safety_flags text[],
                                        p_slot_limit int)
RETURNS TABLE (o_replayed boolean, o_message_id uuid, o_created_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_id uuid := uuid_v7();
  v_known message_client_ids%ROWTYPE;
  c conversations%ROWTYPE;
  cp conversation_participants%ROWTYPE;
  v_other uuid;
  v_created timestamptz;
  v_media_kind media_kind_t;
  v_bad int;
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
  IF p_kind IS NULL OR p_kind NOT IN ('text', 'voice', 'image') THEN
    RAISE EXCEPTION 'kind not allowed' USING ERRCODE = '22023';
  END IF;
  IF p_safety_verdict IS NULL OR p_safety_verdict NOT IN ('clean', 'warned') THEN
    RAISE EXCEPTION 'safety verdict not allowed' USING ERRCODE = '22023';
  END IF;

  -- a. Idempotency first (rule 22).
  INSERT INTO message_client_ids (sender_id, client_msg_id, conversation_id, message_id)
  VALUES (p_sender, p_client_msg_id, p_conversation, v_id)
  ON CONFLICT (sender_id, client_msg_id) DO NOTHING;
  IF NOT FOUND THEN
    SELECT * INTO v_known FROM message_client_ids
     WHERE sender_id = p_sender AND client_msg_id = p_client_msg_id;
    IF v_known.conversation_id IS DISTINCT FROM p_conversation THEN
      RAISE EXCEPTION 'client id reused' USING ERRCODE = '22023';
    END IF;
    RETURN QUERY SELECT true, m.id, m.created_at FROM messages m
                  WHERE m.conversation_id = v_known.conversation_id AND m.id = v_known.message_id;
    RETURN;
  END IF;

  -- b. The conversation, locked: sends in one conversation are serialised (its counters move).
  SELECT * INTO c FROM conversations WHERE id = p_conversation FOR NO KEY UPDATE;
  SELECT * INTO cp FROM conversation_participants
   WHERE conversation_id = p_conversation AND user_id = p_sender;
  IF c.id IS NULL OR cp.user_id IS NULL THEN
    RAISE EXCEPTION 'not a participant' USING ERRCODE = '42501';
  END IF;
  v_other := CASE WHEN c.user_a = p_sender THEN c.user_b ELSE c.user_a END;
  IF c.state <> 'open' OR cp.read_only_reason IS NOT NULL OR cp.hidden_at IS NOT NULL
     OR is_blocked_pair(p_sender, v_other) THEN
    RAISE EXCEPTION 'not live' USING ERRCODE = '55000';
  END IF;

  -- c. A new thread for the sender takes a slot (GAP-MOD08-01; rule 13).
  IF NOT cp.holds_slot THEN
    IF EXISTS (SELECT 1 FROM account_restrictions r
                WHERE r.user_id = p_sender AND r.lifted_at IS NULL AND r.starts_at <= now()
                  AND (r.ends_at IS NULL OR r.ends_at > now()) AND 'new_conversations' = ANY (r.scope)) THEN
      RAISE EXCEPTION 'restricted' USING ERRCODE = '42501';
    END IF;
    PERFORM acquire_conversation_slot(p_conversation, p_sender, p_slot_limit);
  END IF;

  -- d. What the message points at.
  IF p_reply_to IS NOT NULL AND NOT EXISTS (SELECT 1 FROM messages m
                                            WHERE m.conversation_id = p_conversation AND m.id = p_reply_to) THEN
    RAISE EXCEPTION 'reply not found' USING ERRCODE = '22023';
  END IF;
  IF p_effect_key IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM message_effects e JOIN users u ON u.id = p_sender
        WHERE e.key = p_effect_key AND e.is_active AND u.role >= e.min_role) THEN
    RAISE EXCEPTION 'effect not allowed' USING ERRCODE = '22023';
  END IF;
  v_media_kind := CASE WHEN p_kind = 'voice' THEN 'chat_voice' ELSE 'chat_image' END;
  IF (p_kind = 'voice' AND coalesce(cardinality(p_media), 0) <> 1)
     OR (p_kind = 'image' AND coalesce(cardinality(p_media), 0) = 0) THEN
    RAISE EXCEPTION 'media not usable' USING ERRCODE = '22023';
  END IF;
  IF v_media_kind = 'chat_image'
     AND coalesce(cardinality(p_media), 0) > config_int('chat.images_per_message_max', 10) THEN
    RAISE EXCEPTION 'too many images' USING ERRCODE = '22023';
  END IF;
  IF coalesce(cardinality(p_media), 0) > 0 THEN
    SELECT count(*) INTO v_bad FROM unnest(p_media) AS x(id)
     WHERE NOT EXISTS (SELECT 1 FROM media_assets a
                        WHERE a.id = x.id AND a.user_id = p_sender AND a.kind = v_media_kind
                          AND a.status = 'active' AND a.moderation_status = 'approved'
                          AND a.deleted_at IS NULL);
    IF v_bad > 0 OR cardinality(p_media) <> (SELECT count(DISTINCT x) FROM unnest(p_media) AS x) THEN
      RAISE EXCEPTION 'media not usable' USING ERRCODE = '22023';
    END IF;
    IF p_kind = 'voice' AND EXISTS (SELECT 1 FROM media_assets a
                                     WHERE a.id = p_media[1]
                                       AND (a.duration_ms IS NULL
                                            OR a.duration_ms > config_int('chat.voice_max_seconds', 60) * 1000)) THEN
      RAISE EXCEPTION 'voice too long' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- e. The message and what moves with it.
  INSERT INTO messages (conversation_id, id, sender_id, kind, body, reply_to_id, effect_key,
                        safety_flags, safety_verdict)
  VALUES (p_conversation, v_id, p_sender, p_kind, p_body, p_reply_to, p_effect_key,
          coalesce(p_safety_flags, '{}'), p_safety_verdict)
  RETURNING created_at INTO v_created;
  INSERT INTO message_attachments (conversation_id, message_id, message_created_at, media_id, position)
  SELECT p_conversation, v_id, v_created, x.id, (x.n - 1)::smallint
    FROM unnest(coalesce(p_media, '{}'::uuid[])) WITH ORDINALITY AS x(id, n);
  UPDATE conversations
     SET last_message_at = v_created,
         last_message_preview = CASE WHEN p_kind = 'text' THEN left(p_body, 120) END,
         last_sender_id = p_sender,
         message_count = message_count + 1
   WHERE id = p_conversation;
  UPDATE conversation_participants SET unread_count = unread_count + 1
   WHERE conversation_id = p_conversation AND user_id = v_other;
  UPDATE message_failures SET resolution = 'sent', resolved_at = now()
   WHERE sender_id = p_sender AND client_msg_id = p_client_msg_id AND resolved_at IS NULL;
  RETURN QUERY SELECT false, v_id, v_created;
END $$;
COMMENT ON FUNCTION send_message(uuid, uuid, uuid, message_kind_t, text, uuid, text, uuid[], safety_verdict_t, text[], int) IS
  'The only write path of a member''s chat message (MOD-08 plan §4.1 POST /v1/conversations/{id}/messages; rules 8, 13, 14, 20, 22). Definer with the 0007 actor guard: idempotency key first (a repeat returns the original, replayed), the conversation locked and re-checked (blocked reads as not live), a slot taken for a new thread under the chat.slots advisory lock, media and effect checked, then the message, its attachments, the last-message columns and the unread count. Migration 0084 (TRX-257).';
REVOKE ALL ON FUNCTION send_message(uuid, uuid, uuid, message_kind_t, text, uuid, text, uuid[], safety_verdict_t, text[], int) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 2. record_message_failure()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION record_message_failure(p_sender uuid, p_conversation uuid, p_client_msg_id uuid,
                                                  p_reason send_failure_t, p_rule_ids uuid[],
                                                  p_body_hash bytea)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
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
  IF p_conversation IS NOT NULL AND NOT EXISTS (SELECT 1 FROM conversation_participants cp
                                                WHERE cp.conversation_id = p_conversation AND cp.user_id = p_sender) THEN
    RAISE EXCEPTION 'not a participant' USING ERRCODE = '42501';
  END IF;
  INSERT INTO message_failures (conversation_id, sender_id, client_msg_id, reason, matched_rule_ids, body_hash)
  VALUES (p_conversation, p_sender, p_client_msg_id, p_reason, coalesce(p_rule_ids, '{}'), p_body_hash)
  ON CONFLICT (sender_id, client_msg_id) DO UPDATE
     SET reason = EXCLUDED.reason,
         matched_rule_ids = EXCLUDED.matched_rule_ids,
         body_hash = EXCLUDED.body_hash,
         retry_count = least(message_failures.retry_count + 1, 20),
         last_retry_at = now(),
         resolution = NULL,
         resolved_at = NULL;
END $$;
COMMENT ON FUNCTION record_message_failure(uuid, uuid, uuid, send_failure_t, uuid[], bytea) IS
  'The ES6 failure row of a chat send (MOD-08 rule 15): by sender and client id, a repeat raises retry_count (at most 20). body_hash is a SHA-256, never the body. Definer with the 0007 actor guard. Migration 0084 (TRX-257).';
REVOKE ALL ON FUNCTION record_message_failure(uuid, uuid, uuid, send_failure_t, uuid[], bytea) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 3. Config keys (PLACEHOLDERs: GAP-MOD08-08, GAP-MOD08-28).
-- ---------------------------------------------------------------------------------------------
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, group_key) VALUES
  ('chat.early_message_count', '20', 'int', 'Messages in a conversation below which a message is checked as an early chat (rule 14). PLACEHOLDER: owner to confirm', false, 'GAP-MOD08-08', 'chat'),
  ('chat.voice_max_seconds', '60', 'int', 'Longest chat voice note. PLACEHOLDER: owner to confirm', true, 'GAP-MOD08-08', 'chat'),
  ('chat.images_per_message_max', '10', 'int', 'Most images in one chat message. PLACEHOLDER: owner to confirm', true, 'GAP-MOD08-08', 'chat')
ON CONFLICT (key) DO NOTHING;
UPDATE remote_config SET unit = 'messages', min_value = 1, max_value = 1000 WHERE key = 'chat.early_message_count' AND unit IS NULL;
UPDATE remote_config SET unit = 'seconds', min_value = 5, max_value = 300 WHERE key = 'chat.voice_max_seconds' AND unit IS NULL;
UPDATE remote_config SET unit = 'images', min_value = 1, max_value = 10 WHERE key = 'chat.images_per_message_max' AND unit IS NULL;
