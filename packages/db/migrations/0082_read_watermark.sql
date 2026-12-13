-- MOD-08-API-05 (P-0449; TRX-255; MOD-08 rule 12).
--
-- read_watermark(conversation): the other member's read position for the thread's read receipts.
-- conversation_participants is under row-level security with the caller's own row only (0071,
-- cp_member_read), so the member's transaction cannot read where the other member has read to;
-- widening that policy would expose the rest of their row (unread count, mute, archive, hidden).
-- The function runs as its owner and answers one row, only when:
--   * the caller is a participant of the conversation, and it is not a message request (the
--     sender of a request never sees read status before acceptance);
--   * the pair is not blocked either way (is_blocked_pair);
--   * the other member sends read receipts: their per-chat choice, else their user_settings one.
-- Otherwise it answers no row. The viewer's own `chat.read_receipts` (Gold) is checked by the API
-- before it calls this. Pinned search_path; not executable by PUBLIC; roles.sql grants app_api.
--
-- Run notes
--   * Additive; safe on a live database. CREATE OR REPLACE keeps a re-run harmless.
--   * Down: DROP FUNCTION read_watermark(uuid).

CREATE OR REPLACE FUNCTION read_watermark(p_conversation uuid)
RETURNS TABLE (o_user_id uuid, o_last_read_message_id uuid, o_last_read_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT other.user_id, other.last_read_message_id, other.last_read_at
    FROM conversations c
    JOIN conversation_participants mine
      ON mine.conversation_id = c.id AND mine.user_id = app_current_user_id()
    JOIN conversation_participants other
      ON other.conversation_id = c.id AND other.user_id <> app_current_user_id()
    LEFT JOIN user_settings s ON s.user_id = other.user_id
   WHERE c.id = p_conversation
     AND c.state <> 'request'
     AND NOT is_blocked_pair(app_current_user_id(), other.user_id)
     AND coalesce(other.send_read_receipts, s.send_read_receipts, true);
$$;

COMMENT ON FUNCTION read_watermark(uuid) IS
  'The other participant''s read position for the caller''s thread, when they send receipts, the pair is not blocked and the conversation is not a request; no row otherwise. Called only by the thread read (TRX-255).';

REVOKE EXECUTE ON FUNCTION read_watermark(uuid) FROM PUBLIC;
