-- 0087 · MOD-08-API-07 (P-0451; TRX-262; GAP-MOD08-23, GAP-MOD08-31): what a sent message and a
-- participant's read position may still become, as ruled by api-coordinator on 12 Dec 2026.
-- Phase: expand. One trigger, two functions and one index are added; four member column grants
-- are taken back (roles/roles.sql).
--
-- 1. messages_integrity (trigger, every role: the API, the worker and the owner alike). A delete is
--    one way: once deleted_at is set it never changes (it cannot return to null, nor move). The body
--    never changes after the send; it may become NULL only on a row already deleted, for an erasure
--    job (GAP-MOD08-31: that job must leave a body under a report or a legal hold). There is no edit
--    path: the contract has no edit route, so edits do not exist (GAP-MOD08-23). Refusals:
--      55000 'message delete is final'      deleted_at changed once set
--      55000 'message body is final'        body changed, other than to NULL on a deleted row
-- 2. delete_message(message, member): the sender's delete, as definer with the 0007 actor guard.
--    Only the sender, in a conversation they take part in. It sets deleted_at (a repeat changes
--    nothing and answers false); when it was the conversation's last message the preview becomes
--    NULL (the client shows its placeholder); when the other member had not read it, their unread
--    count goes down by one. Members write nothing in conversations, hence a definer. Refusals:
--      42501 'actor mismatch' / 'member context required'  the 0007 actor guard
--      42501 'not the sender'     no such message, or not the member's own in a thread of theirs
-- 3. mark_read(conversation, member, message): the member's read position, same guard. The message
--    is one of this conversation's; the position only moves forward, by (created_at, id); it sets
--    last_read_message_id and last_read_at, and recounts unread_count as the other member's
--    undeleted messages after it. Answers whether it moved, and last_read_at. read_watermark()
--    (0082) reads the same columns, so its rules hold unchanged. Refusals:
--      42501 'not a participant'  the member has no row in the conversation
--      22023 'message not in conversation'
-- 4. idx_messages_id: DELETE /v1/messages/{id} and the reaction routes name a message by its id
--    alone; the primary key leads with the conversation, so without this index each call would read
--    every partition. The table is still small, so building it now costs nothing.
-- 5. Member grants taken back (roles.sql): UPDATE on messages (body, deleted_at: findings of
--    P-0451, a member could rewrite a sent body or bring back a deleted one) and UPDATE of
--    last_read_message_id, last_read_at and unread_count on conversation_participants (a member
--    could set a forged read position, which read_watermark() would show the other member).
--    muted_until, archived_at and send_read_receipts stay the member's own (cp_member_update).
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: the grants and EXECUTE on both functions live there.
--   * Every statement is safe to run a second time.

-- ---------------------------------------------------------------------------------------------
-- 1. messages_integrity
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION messages_integrity() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
    RAISE EXCEPTION 'message delete is final' USING ERRCODE = '55000';
  END IF;
  IF NEW.body IS DISTINCT FROM OLD.body
     AND NOT (NEW.body IS NULL AND NEW.deleted_at IS NOT NULL) THEN
    RAISE EXCEPTION 'message body is final' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;
COMMENT ON FUNCTION messages_integrity() IS
  'messages: a delete is final and a body never changes after the send (NULL allowed only on a deleted row, for erasure). Every role. Migration 0087 (TRX-262, GAP-MOD08-23).';
REVOKE ALL ON FUNCTION messages_integrity() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_messages_integrity ON messages;
CREATE TRIGGER trg_messages_integrity BEFORE UPDATE OF body, deleted_at ON messages
  FOR EACH ROW EXECUTE FUNCTION messages_integrity();

-- ---------------------------------------------------------------------------------------------
-- 2. delete_message()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION delete_message(p_message uuid, p_user uuid)
RETURNS TABLE (o_deleted boolean, o_conversation_id uuid, o_deleted_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  m messages%ROWTYPE;
  c conversations%ROWTYPE;
  v_other uuid;
  v_now timestamptz := now();
  v_last uuid;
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
  SELECT * INTO m FROM messages WHERE id = p_message;
  IF m.id IS NULL OR m.sender_id IS DISTINCT FROM p_user
     OR NOT EXISTS (SELECT 1 FROM conversation_participants cp
                     WHERE cp.conversation_id = m.conversation_id AND cp.user_id = p_user) THEN
    RAISE EXCEPTION 'not the sender' USING ERRCODE = '42501';
  END IF;
  -- The conversation first, as send_message() locks it: its last message and counts move together.
  SELECT * INTO c FROM conversations WHERE id = m.conversation_id FOR NO KEY UPDATE;
  SELECT * INTO m FROM messages
   WHERE conversation_id = m.conversation_id AND id = m.id AND created_at = m.created_at FOR UPDATE;
  IF m.deleted_at IS NOT NULL THEN
    RETURN QUERY SELECT false, m.conversation_id, m.deleted_at;
    RETURN;
  END IF;
  UPDATE messages SET deleted_at = v_now
   WHERE conversation_id = m.conversation_id AND id = m.id AND created_at = m.created_at;
  SELECT x.id INTO v_last FROM messages x
   WHERE x.conversation_id = m.conversation_id ORDER BY x.created_at DESC, x.id DESC LIMIT 1;
  IF v_last = m.id THEN
    UPDATE conversations SET last_message_preview = NULL WHERE id = m.conversation_id;
  END IF;
  v_other := CASE WHEN c.user_a = p_user THEN c.user_b ELSE c.user_a END;
  -- Unread for the other member: after their read position (or with none yet).
  UPDATE conversation_participants cp SET unread_count = greatest(cp.unread_count - 1, 0)
   WHERE cp.conversation_id = m.conversation_id AND cp.user_id = v_other
     AND (cp.last_read_message_id IS NULL
          OR NOT EXISTS (SELECT 1 FROM messages r
                          WHERE r.conversation_id = m.conversation_id AND r.id = cp.last_read_message_id
                            AND (r.created_at, r.id) >= (m.created_at, m.id)));
  RETURN QUERY SELECT true, m.conversation_id, v_now;
END $$;
COMMENT ON FUNCTION delete_message(uuid, uuid) IS
  'The sender deletes their message (MOD-08 plan §4.1 DELETE /v1/messages/{id}): deleted_at set once (a repeat answers false), the preview cleared when it was the last message, the other member''s unread count lowered when unread. Definer with the 0007 actor guard. Migration 0087 (TRX-262).';
REVOKE ALL ON FUNCTION delete_message(uuid, uuid) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 3. mark_read()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION mark_read(p_conversation uuid, p_user uuid, p_message uuid)
RETURNS TABLE (o_moved boolean, o_last_read_message_id uuid, o_last_read_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  cp conversation_participants%ROWTYPE;
  target messages%ROWTYPE;
  current_mark messages%ROWTYPE;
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
  SELECT * INTO cp FROM conversation_participants
   WHERE conversation_id = p_conversation AND user_id = p_user FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not a participant' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO target FROM messages WHERE conversation_id = p_conversation AND id = p_message;
  IF target.id IS NULL THEN
    RAISE EXCEPTION 'message not in conversation' USING ERRCODE = '22023';
  END IF;
  IF cp.last_read_message_id IS NOT NULL THEN
    SELECT * INTO current_mark FROM messages
     WHERE conversation_id = p_conversation AND id = cp.last_read_message_id;
    -- Forward only: a position at or after the target stays.
    IF current_mark.id IS NOT NULL
       AND (current_mark.created_at, current_mark.id) >= (target.created_at, target.id) THEN
      RETURN QUERY SELECT false, cp.last_read_message_id, cp.last_read_at;
      RETURN;
    END IF;
  END IF;
  UPDATE conversation_participants
     SET last_read_message_id = target.id,
         last_read_at = now(),
         unread_count = (SELECT count(*) FROM messages x
                          WHERE x.conversation_id = p_conversation
                            AND x.sender_id IS DISTINCT FROM p_user AND x.deleted_at IS NULL
                            AND (x.created_at, x.id) > (target.created_at, target.id))
   WHERE conversation_id = p_conversation AND user_id = p_user
  RETURNING last_read_message_id, last_read_at INTO cp.last_read_message_id, cp.last_read_at;
  RETURN QUERY SELECT true, cp.last_read_message_id, cp.last_read_at;
END $$;
COMMENT ON FUNCTION mark_read(uuid, uuid, uuid) IS
  'The member''s read position (MOD-08 plan §4.1 POST /v1/conversations/{id}/read, rule 12): forward only by (created_at, id), the message one of this conversation''s; unread_count recounted. Definer with the 0007 actor guard. Migration 0087 (TRX-262).';
REVOKE ALL ON FUNCTION mark_read(uuid, uuid, uuid) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 4. idx_messages_id
-- ---------------------------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_messages_id ON messages (id);
