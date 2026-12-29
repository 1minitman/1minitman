-- 0336 · P-1148 (TRX-922; MOD-08, MOD-08-WRK-04): purge_messages() bounded by its batch, every
-- purge and hold rule kept; an index for erasure's reactions delete. Phase: expand (a function
-- body and two indexes; no table, column, key or grant changes).
--
-- The worker survey (P-1144, 50k members, ~82k due rows) timed one purge_messages(500) call at
-- 38.8 s cold and 16-17 s warm, against the worker login's 120 s statement limit (the job calls it
-- on database.sql, outside withWorkerTx). Of a 16.4 s call, 9.2 s went to pass a's held count and
-- 5.2 s to pass b's: each visited EVERY due row and called message_purge_held() per message, and
-- pass a's also probed every message partition for every conversation ever closed past the window,
-- including the ones whose messages were long gone (the conversation row stays). The deletes and
-- erases themselves took about 1.15 s. So the cost tracked the backlog and the table, not the batch.
--
-- Redefined from its latest body (0318, P-1054), with the same signature, return columns, SECURITY
-- DEFINER, search_path, config keys, `off` reporting, passes c, c2 and d (verbatim) and media
-- release statements (verbatim). What changed is how passes a and b pick their batch:
--   * The batch limit is applied before the held count, not after: each pass walks its due rows,
--     calls message_purge_held() on each one it visits, and stops as soon as it has p_batch rows
--     that are not held. o_held counts the held rows it passed over on the way (still at most one
--     batch per pass). On a call that drains the pass (fewer than p_batch taken) it visits every
--     due row, so o_held is then exactly the old figure (held due rows, counted up to one batch);
--     on a call that fills its batch it can be lower. The worker logs the most seen over a run.
--   * Pass a visits only closed conversations that still have a message (EXISTS on
--     idx_messages_thread, each partition's (conversation_id, created_at) index). A conversation
--     held as a whole (message_purge_held(conversation, NULL): a legal hold on it or either member,
--     or a report between the pair) is skipped after one call, its messages counted as held up to
--     the batch, instead of one call per message. Within any other conversation each message is
--     still checked with message_purge_held(conversation, message), which adds the reports about
--     that message. A held conversation's messages are never taken: message_purge_held() with
--     NULL is the same test without the message's own reports, so it is true only when every
--     message of the conversation is held.
--   * A known cost, accepted by the coordinator (27 Dec 2026): until its batch fills, pass a still
--     probes each closed conversation past the window, about 0.016 ms each (8,000 already emptied:
--     0.13 s on the 50k load database). It grows only with closed conversations; one call would
--     reach the worker's 120 s statement limit at about 7 million of them.
--     No marker column: the EXISTS probe is one index lookup per message partition, so a drained
--     conversation costs microseconds per call (measured in P-1148), where a marker would add a
--     column to `conversations` and a rule that no message is ever inserted into a closed
--     conversation once marked (send_message and the meet-up writes refuse a closed one today).
--   * Pass b reads its due rows through a new partial index, idx_messages_erase_due (deleted_at)
--     WHERE deleted_at IS NOT NULL AND body IS NOT NULL: only rows still waiting for their body
--     to be erased (they leave it when erased), instead of a scan of every message.
--   * Both passes then claim the rows they picked with FOR UPDATE SKIP LOCKED, re-checking in the
--     same statement every condition the old due query had (closed past the window / deleted
--     past the window with a body, and NOT message_purge_held()), so a hold that lands between
--     the walk and the claim still keeps the message. The re-check names the picked keys
--     (k.conversation_id, k.id), not the messages row, so it runs once per picked row and never
--     on a message the join has not matched yet.
-- erasure.run (apps/worker/src/erasure/steps.ts) deletes `reactions` by target_id for a member
-- (manifest row "reactions", column target_id); no index led by target_id covered every kind
-- (idx_reactions_likes_grid is partial: likes not undone), so it scanned the table (1.0 s warm,
-- 2.2 s cold at 50k members, P-1144). idx_reactions_target (target_id) serves it and the
-- ON DELETE CASCADE from users. The tables are small before launch, so both indexes are a plain
-- CREATE INDEX IF NOT EXISTS (1MM-DB-04 §10.3, first row; as 0213); idx_messages_erase_due is
-- created on the partitioned parent, so every partition, and every partition made later, has it.
-- A test (change-set-0336.test.ts) keeps the 0318 body as a test-only function and checks that
-- both, each run until no work is left, delete, erase and keep the same rows over a fixture of
-- holds, windows, kinds and partitions; it pins md5(pg_get_functiondef()) of
-- message_purge_held(uuid, uuid), whose NULL-message reading pass a relies on.
--
-- Run notes
--   * Safe to run a second time (CREATE OR REPLACE; IF NOT EXISTS).
--   * CREATE OR REPLACE keeps the grants; REVOKE FROM PUBLIC and app_worker's EXECUTE (roles.sql)
--     restated as 0318 does.
--   * After launch, an index on messages or reactions needs the non-transactional path
--     (GAP-DB02-01 / GAP-DB04-04); this file is for before launch.
--   * Down: re-run 0318's definition of purge_messages(int); DROP INDEX IF EXISTS
--     idx_messages_erase_due, idx_reactions_target.

CREATE INDEX IF NOT EXISTS idx_messages_erase_due ON messages (deleted_at)
  WHERE deleted_at IS NOT NULL AND body IS NOT NULL;
COMMENT ON INDEX idx_messages_erase_due IS
  'purge_messages() pass b (0336, P-1148): deleted messages whose body is not yet erased, by deletion time.';

CREATE INDEX IF NOT EXISTS idx_reactions_target ON reactions (target_id);
COMMENT ON INDEX idx_reactions_target IS
  'erasure.run''s DELETE FROM reactions WHERE target_id = member, and the ON DELETE CASCADE from users (0336, P-1148).';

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
  v_cut timestamptz;
  v_conv uuid;
  v_row record;
  v_taken int;
  v_c uuid[];
  v_i uuid[];
  v_t timestamptz[];
BEGIN
  IF p_batch IS NULL OR p_batch < 1 OR p_batch > 10000 THEN
    RAISE EXCEPTION 'batch out of range' USING ERRCODE = '22023';
  END IF;

  -- a. Messages of conversations closed long enough ago.
  IF v_closed IS NULL OR jsonb_typeof(v_closed) <> 'number' THEN
    v_off := v_off + 1;
  ELSE
    v_cut := now() - make_interval(days => (v_closed #>> '{}')::int);
    v_held_part := 0;
    v_taken := 0;
    v_c := '{}';
    v_i := '{}';
    v_t := '{}';
    -- 0336: walk the closed conversations that still have a message, and stop at one batch.
    <<conversations>>
    FOR v_conv IN
      SELECT c.id FROM conversations c
       WHERE c.state = 'closed' AND c.closed_at <= v_cut
         AND EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id)
    LOOP
      IF message_purge_held(v_conv, NULL) THEN
        -- Held as a whole: every message is held; counted up to one batch, never taken.
        IF v_held_part < p_batch THEN
          SELECT v_held_part + count(*)::int INTO v_held_part
            FROM (SELECT 1 FROM messages m WHERE m.conversation_id = v_conv
                   LIMIT p_batch - v_held_part) h;
        END IF;
        CONTINUE;
      END IF;
      FOR v_row IN SELECT m.id, m.created_at FROM messages m WHERE m.conversation_id = v_conv LOOP
        IF message_purge_held(v_conv, v_row.id) THEN
          v_held_part := LEAST(v_held_part + 1, p_batch);
        ELSE
          v_c := array_append(v_c, v_conv);
          v_i := array_append(v_i, v_row.id);
          v_t := array_append(v_t, v_row.created_at);
          v_taken := v_taken + 1;
          EXIT conversations WHEN v_taken >= p_batch;
        END IF;
      END LOOP;
    END LOOP;

    WITH due AS (
      SELECT m.conversation_id, m.id, m.created_at
        FROM unnest(v_c, v_i, v_t) AS k(conversation_id, id, created_at)
        JOIN messages m ON m.conversation_id = k.conversation_id AND m.id = k.id
                       AND m.created_at = k.created_at
       WHERE EXISTS (SELECT 1 FROM conversations c
                      WHERE c.id = k.conversation_id AND c.state = 'closed' AND c.closed_at <= v_cut)
         AND NOT message_purge_held(k.conversation_id, k.id)
         FOR UPDATE OF m SKIP LOCKED
    ), released AS (
      -- 0318 (M3): the chat media attached to these messages is released for the media purge,
      -- unless a message kept by this batch (another conversation's, a held one) still carries it.
      UPDATE media_assets a
         SET purge_reason = 'chat_released', purge_after = LEAST(a.purge_after, now())
       WHERE a.kind IN ('chat_image', 'chat_voice')
         AND a.id IN (SELECT ma.media_id FROM message_attachments ma
                        JOIN due d ON d.conversation_id = ma.conversation_id AND d.id = ma.message_id
                                  AND d.created_at = ma.message_created_at)
         AND NOT EXISTS (SELECT 1 FROM message_attachments o
                          WHERE o.media_id = a.id
                            AND NOT EXISTS (SELECT 1 FROM due d
                                             WHERE d.conversation_id = o.conversation_id
                                               AND d.id = o.message_id
                                               AND d.created_at = o.message_created_at))
      RETURNING 1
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
    v_held := v_held + v_held_part;
  END IF;

  -- b. The bodies of messages deleted long enough ago (0087: NULL on a deleted row only).
  IF v_erase IS NULL OR jsonb_typeof(v_erase) <> 'number' THEN
    v_off := v_off + 1;
  ELSE
    -- 0318 (M3): the chat media of messages deleted long enough ago (a body or not) is released
    -- for the media purge, unless a message that is not (live, held, or deleted more recently)
    -- still carries it. An asset released already is not taken again.
    UPDATE media_assets a
       SET purge_reason = 'chat_released', purge_after = LEAST(a.purge_after, now())
     WHERE a.kind IN ('chat_image', 'chat_voice')
       AND a.purge_reason IS DISTINCT FROM 'chat_released'
       AND a.id IN (SELECT ma.media_id FROM message_attachments ma
                      JOIN messages m ON m.conversation_id = ma.conversation_id
                                     AND m.id = ma.message_id AND m.created_at = ma.message_created_at
                     WHERE m.deleted_at IS NOT NULL
                       AND m.deleted_at <= now() - make_interval(days => (v_erase #>> '{}')::int)
                       AND NOT message_purge_held(m.conversation_id, m.id))
       AND NOT EXISTS (SELECT 1 FROM message_attachments o
                         JOIN messages om ON om.conversation_id = o.conversation_id
                                         AND om.id = o.message_id
                                         AND om.created_at = o.message_created_at
                        WHERE o.media_id = a.id
                          AND NOT (om.deleted_at IS NOT NULL
                                   AND om.deleted_at <= now() - make_interval(days => (v_erase #>> '{}')::int)
                                   AND NOT message_purge_held(om.conversation_id, om.id)));
    v_cut := now() - make_interval(days => (v_erase #>> '{}')::int);
    v_held_part := 0;
    v_taken := 0;
    v_c := '{}';
    v_i := '{}';
    v_t := '{}';
    -- 0336: walk the rows still waiting for their body to go (idx_messages_erase_due), and stop
    -- at one batch.
    FOR v_row IN
      SELECT m.conversation_id, m.id, m.created_at FROM messages m
       WHERE m.deleted_at IS NOT NULL AND m.body IS NOT NULL AND m.deleted_at <= v_cut
    LOOP
      IF message_purge_held(v_row.conversation_id, v_row.id) THEN
        v_held_part := LEAST(v_held_part + 1, p_batch);
      ELSE
        v_c := array_append(v_c, v_row.conversation_id);
        v_i := array_append(v_i, v_row.id);
        v_t := array_append(v_t, v_row.created_at);
        v_taken := v_taken + 1;
        EXIT WHEN v_taken >= p_batch;
      END IF;
    END LOOP;

    WITH due AS (
      SELECT m.conversation_id, m.id, m.created_at
        FROM unnest(v_c, v_i, v_t) AS k(conversation_id, id, created_at)
        JOIN messages m ON m.conversation_id = k.conversation_id AND m.id = k.id
                       AND m.created_at = k.created_at
       WHERE m.deleted_at IS NOT NULL AND m.body IS NOT NULL AND m.deleted_at <= v_cut
         AND NOT message_purge_held(k.conversation_id, k.id)
         FOR UPDATE OF m SKIP LOCKED
    ), erased AS (
      UPDATE messages x SET body = NULL FROM due
       WHERE x.conversation_id = due.conversation_id AND x.id = due.id AND x.created_at = due.created_at
      RETURNING 1
    )
    SELECT count(*) INTO v_erased FROM erased;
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
    -- c2. Group post idempotency keys (0134, GAP-MOD12-14, P-0835), on the same key: counted
    -- with pass c in o_client_ids, so the result keeps its shape.
    WITH due AS (
      SELECT k.sender_id, k.client_msg_id FROM group_message_client_ids k
       WHERE k.created_at <= now() - make_interval(days => (v_ids #>> '{}')::int)
       LIMIT p_batch
         FOR UPDATE SKIP LOCKED
    ), gone AS (
      DELETE FROM group_message_client_ids x USING due
       WHERE x.sender_id = due.sender_id AND x.client_msg_id = due.client_msg_id
      RETURNING 1
    )
    SELECT v_client + count(*) INTO v_client FROM gone;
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
  'One batch of the message purge (messages.purge, MOD-08-WRK-04): messages of conversations closed chat.closed_purge_days ago deleted, bodies of messages deleted chat.deleted_erase_days ago erased, idempotency keys (chat and group posts, 0238) and failure rows past their retention deleted; held messages (message_purge_held) kept; rows claimed FOR UPDATE SKIP LOCKED; a key not set turns its pass off. The chat media of purged and erased messages that no kept message carries is released (purge_reason chat_released) for the media purge (0318). Each pass stops at one batch, and o_held counts the held rows it passed over on the way, up to one batch (0336). Worker only. Migration 0093 (TRX-268); group post keys added by 0238 (P-0835, TRX-609); media release by 0318 (P-1054, TRX-830); bounded by its batch by 0336 (P-1148, TRX-922).';
REVOKE ALL ON FUNCTION purge_messages(int) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_worker') THEN
    GRANT EXECUTE ON FUNCTION purge_messages(int) TO app_worker;
  END IF;
END $$;
