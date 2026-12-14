-- 0093 · MOD-08-WRK-04 (P-0457; TRX-268; GAP-MOD08-07, GAP-MOD08-31): the message purge, as ruled by
-- api-coordinator on 12 Dec 2026. Phase: expand. Two functions and four config keys are added.
-- The job row `messages.purge` (hourly, destructive, never run on demand) is 0007's (TRX-049).
--
-- 1. message_purge_held(conversation, message): true while a message must be kept. It fails
--    closed: any of these keeps it.
--      * a legal hold (live or pending approval: has_legal_hold) on the conversation, or on either
--        member of it;
--      * a report that concerns it, that is, about this message (subject message), or by one member
--        of the pair about the other (any subject: user, message, dm_request, call; reporter and
--        reported both in the pair), when
--        that report is unresolved (open, triaged, in_review), is under a legal hold itself, or
--        asked for messages (include_messages) while no message snapshot was frozen for it
--        (report_evidence): the source stays until the evidence exists.
--    GAP-MOD08-31 is closed by this: the erasure below spares every held message.
-- 2. purge_messages(batch): one batch of each pass, every row claimed with FOR UPDATE SKIP LOCKED
--    so two runs never take the same rows, held rows left alone:
--      a. delete the messages of conversations closed `chat.closed_purge_days` ago (attachments and
--         reactions cascade; the conversation row stays, and loses its last_message_preview, which
--         may quote a purged message);
--      b. erase the body of messages deleted `chat.deleted_erase_days` ago (body NULL on a deleted
--         row: the one change 0087's trigger allows);
--      c. delete message_client_ids older than `chat.client_ids_retention_days` (idempotency keys);
--      d. delete message_failures older than `chat.failures_retention_days` (ES6 rows).
--    A key that is not set (JSON null) turns its pass off. Returns the rows of each pass, the held
--    rows passed over (counted up to one batch), and the passes that were off. EXECUTE: app_worker
--    only (roles.sql).
-- 3. Config keys, group chat, none public. The two that delete members' messages carry the owner's
--    decision of 14 Dec 2026 (GAP-MOD08-40, closed): messages go 90 days after their conversation
--    closes, a deleted message's body 30 days after the delete. Setting either key to null turns
--    its pass off again. The two operational ones are set (7 and 30 days, as the tables' comments
--    say).
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: EXECUTE on purge_messages() is granted there.
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0007 and 0062.
--   * Safe to run a second time.

-- ---------------------------------------------------------------------------------------------
-- 1. message_purge_held()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION message_purge_held(p_conversation uuid, p_message uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM conversations c
     WHERE c.id = p_conversation
       AND (has_legal_hold('conversation', c.id)
            OR has_legal_hold('user', c.user_a)
            OR has_legal_hold('user', c.user_b)
            OR EXISTS (
              SELECT 1 FROM reports r
               WHERE ((r.subject_type = 'message' AND r.subject_id = p_message)
                      OR (r.reported_user_id IN (c.user_a, c.user_b)
                          AND r.reporter_id IN (c.user_a, c.user_b)))
                 AND (r.status IN ('open', 'triaged', 'in_review')
                      OR has_legal_hold('report', r.id)
                      OR (r.include_messages
                          AND NOT EXISTS (SELECT 1 FROM report_evidence e
                                           WHERE e.report_id = r.id AND e.kind = 'message_snapshot')))))
  );
$$;
COMMENT ON FUNCTION message_purge_held(uuid, uuid) IS
  'True while the message purge must keep a message: a legal hold on its conversation or either member, or a report about it (or between the pair) that is unresolved, held, or still missing its message snapshot. Fails closed. Migration 0093 (TRX-268, GAP-MOD08-31).';
REVOKE ALL ON FUNCTION message_purge_held(uuid, uuid) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 2. purge_messages()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION purge_messages(p_batch int)
RETURNS TABLE (o_deleted int, o_erased int, o_held int, o_client_ids int, o_failures int, o_off int)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_closed jsonb := (SELECT value FROM remote_config WHERE key = 'chat.closed_purge_days');
  v_erase jsonb := (SELECT value FROM remote_config WHERE key = 'chat.deleted_erase_days');
  v_ids jsonb := (SELECT value FROM remote_config WHERE key = 'chat.client_ids_retention_days');
  v_fail jsonb := (SELECT value FROM remote_config WHERE key = 'chat.failures_retention_days');
  v_deleted int := 0;
  v_erased int := 0;
  v_held int := 0;
  v_client int := 0;
  v_failures int := 0;
  v_off int := 0;
  v_held_part int;
  v_touched uuid[];
BEGIN
  IF p_batch IS NULL OR p_batch < 1 OR p_batch > 10000 THEN
    RAISE EXCEPTION 'batch out of range' USING ERRCODE = '22023';
  END IF;

  -- a. Messages of conversations closed long enough ago.
  IF v_closed IS NULL OR jsonb_typeof(v_closed) <> 'number' THEN
    v_off := v_off + 1;
  ELSE
    WITH due AS (
      SELECT m.conversation_id, m.id, m.created_at
        FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE c.state = 'closed'
         AND c.closed_at <= now() - make_interval(days => (v_closed #>> '{}')::int)
         AND NOT message_purge_held(m.conversation_id, m.id)
       LIMIT p_batch
         FOR UPDATE OF m SKIP LOCKED
    ), gone AS (
      DELETE FROM messages x USING due
       WHERE x.conversation_id = due.conversation_id AND x.id = due.id AND x.created_at = due.created_at
      RETURNING x.conversation_id
    )
    SELECT count(*), coalesce(array_agg(DISTINCT conversation_id), '{}'::uuid[])
      INTO v_deleted, v_touched FROM gone;
    -- The preview (up to 120 characters of the last text) may quote a purged message, so any
    -- conversation this pass deleted from loses it, held messages or not; a closed conversation
    -- shows no preview.
    UPDATE conversations c SET last_message_preview = NULL
     WHERE c.id = ANY (v_touched)
       AND c.last_message_preview IS NOT NULL;
    SELECT count(*) INTO v_held_part FROM (
      SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE c.state = 'closed'
         AND c.closed_at <= now() - make_interval(days => (v_closed #>> '{}')::int)
         AND message_purge_held(m.conversation_id, m.id)
       LIMIT p_batch) h;
    v_held := v_held + v_held_part;
  END IF;

  -- b. The bodies of messages deleted long enough ago (0087: NULL on a deleted row only).
  IF v_erase IS NULL OR jsonb_typeof(v_erase) <> 'number' THEN
    v_off := v_off + 1;
  ELSE
    WITH due AS (
      SELECT m.conversation_id, m.id, m.created_at
        FROM messages m
       WHERE m.deleted_at IS NOT NULL AND m.body IS NOT NULL
         AND m.deleted_at <= now() - make_interval(days => (v_erase #>> '{}')::int)
         AND NOT message_purge_held(m.conversation_id, m.id)
       LIMIT p_batch
         FOR UPDATE OF m SKIP LOCKED
    ), erased AS (
      UPDATE messages x SET body = NULL FROM due
       WHERE x.conversation_id = due.conversation_id AND x.id = due.id AND x.created_at = due.created_at
      RETURNING 1
    )
    SELECT count(*) INTO v_erased FROM erased;
    SELECT count(*) INTO v_held_part FROM (
      SELECT 1 FROM messages m
       WHERE m.deleted_at IS NOT NULL AND m.body IS NOT NULL
         AND m.deleted_at <= now() - make_interval(days => (v_erase #>> '{}')::int)
         AND message_purge_held(m.conversation_id, m.id)
       LIMIT p_batch) h;
    v_held := v_held + v_held_part;
  END IF;

  -- c. Idempotency keys (operational).
  IF v_ids IS NULL OR jsonb_typeof(v_ids) <> 'number' THEN
    v_off := v_off + 1;
  ELSE
    WITH due AS (
      SELECT k.sender_id, k.client_msg_id FROM message_client_ids k
       WHERE k.created_at <= now() - make_interval(days => (v_ids #>> '{}')::int)
       LIMIT p_batch
         FOR UPDATE SKIP LOCKED
    ), gone AS (
      DELETE FROM message_client_ids x USING due
       WHERE x.sender_id = due.sender_id AND x.client_msg_id = due.client_msg_id
      RETURNING 1
    )
    SELECT count(*) INTO v_client FROM gone;
  END IF;

  -- d. ES6 failure rows (operational).
  IF v_fail IS NULL OR jsonb_typeof(v_fail) <> 'number' THEN
    v_off := v_off + 1;
  ELSE
    WITH due AS (
      SELECT f.id FROM message_failures f
       WHERE f.created_at <= now() - make_interval(days => (v_fail #>> '{}')::int)
       LIMIT p_batch
         FOR UPDATE SKIP LOCKED
    ), gone AS (
      DELETE FROM message_failures x USING due WHERE x.id = due.id RETURNING 1
    )
    SELECT count(*) INTO v_failures FROM gone;
  END IF;

  RETURN QUERY SELECT v_deleted, v_erased, v_held, v_client, v_failures, v_off;
END $$;
COMMENT ON FUNCTION purge_messages(int) IS
  'One batch of the message purge (messages.purge, MOD-08-WRK-04): messages of conversations closed chat.closed_purge_days ago deleted, bodies of messages deleted chat.deleted_erase_days ago erased, idempotency keys and failure rows past their retention deleted; held messages (message_purge_held) kept; rows claimed FOR UPDATE SKIP LOCKED; a key not set turns its pass off. Worker only. Migration 0093 (TRX-268).';
REVOKE ALL ON FUNCTION purge_messages(int) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 3. Config keys (group chat, none public).
-- ---------------------------------------------------------------------------------------------
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, group_key) VALUES
  ('chat.closed_purge_days', '90', 'int', 'Days after a conversation closes before its messages are deleted (owner decision 14 Dec 2026: 90; GAP-MOD08-40). Not set (null): nothing is deleted', false, 'TRX-268', 'chat'),
  ('chat.deleted_erase_days', '30', 'int', 'Days after a message is deleted before its body is erased (owner decision 14 Dec 2026: 30; GAP-MOD08-40). Not set (null): nothing is erased', false, 'TRX-268', 'chat'),
  ('chat.client_ids_retention_days', '7', 'int', 'Days a message idempotency key is kept', false, 'TRX-268', 'chat'),
  ('chat.failures_retention_days', '30', 'int', 'Days a message failure row (ES6) is kept', false, 'TRX-268', 'chat')
ON CONFLICT (key) DO NOTHING;
UPDATE remote_config SET unit = 'days', min_value = 1, max_value = 3650
 WHERE key IN ('chat.closed_purge_days', 'chat.deleted_erase_days', 'chat.client_ids_retention_days',
               'chat.failures_retention_days')
   AND unit IS NULL;
