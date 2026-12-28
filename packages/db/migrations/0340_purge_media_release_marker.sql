-- 0340 · P-1154 (TRX-928; MOD-08, MOD-08-WRK-04): purge_messages() pass b's media release bounded
-- by its batch, through a marker on messages; two indexes for the hold check and the release.
-- Follow-up of P-1148 (0336). Phase: expand (a nullable column, three indexes, a trigger, and
-- purge_messages() re-created with one more result column, last).
--
-- P-1148 bounded passes a and b's body erase, but left pass b's media release (0318) as it was:
-- one statement that, on every call, reads every message deleted past chat.deleted_erase_days and
-- calls message_purge_held() on each, released or not, so its cost grows with every message ever
-- deleted and never with the batch. Its seed had no chat media and no reports, so it did not show.
-- On a 50k-member load database with them (P-1154: 466,726 messages, 93,227 chat images, 1,105
-- reports) and a backlog of 8,000 closed conversations and 30,000 messages deleted 40 days ago,
-- one purge_messages(500) call on develop's plan (no index on message_attachments.media_id) did
-- not finish: cancelled after 1 h 49 min, inside that statement. The plan re-ran a hash join over
-- every message for each asset to release (a quadratic plan, the planner expecting one row). The
-- worker's statement limit is 120 s, so the hourly purge would fail every hour without progress.
-- An index on media_id alone removes the quadratic plan but not the walk over every deleted
-- message (coordinator, 28 Dec 2026: Option 2, the marker; changing what is released is ruled out).
--
-- What changed (what is released is decided by the 0318 rule, unchanged):
--   * messages.media_released_at: set when pass b has checked the message's media; NULL on every
--     message not yet checked. idx_messages_media_pending (deleted_at) WHERE deleted_at IS NOT
--     NULL AND media_released_at IS NULL holds only the deleted messages still to check.
--   * Pass b walks that index past the window, takes at most one batch that are not held, and in
--     one statement (claimed FOR UPDATE SKIP LOCKED, every condition re-checked) releases each
--     chat asset they carry that no message other than one deleted past the window and not held
--     still carries, and stamps them. A held message is passed over unstamped and looked at again
--     on a later call, as the erase walk does. A message with no media is stamped like any other.
--   * An asset that stays because another message still carries it is released later by that
--     message's own check, because it stays unstamped until then: a message is stamped only by a
--     check, after its deletion, and a deletion is final (0087: deleted_at never changes once
--     set). Two cases would leave every carrier stamped, and both unstamp:
--       - a carrier stamped earlier now keeps the asset (held since, or the window lengthened):
--         pass b unstamps it after the check that found it in the way;
--       - a carrier goes (pass a, erasure, a conversation deleted, any cascade): the statement
--         trigger trg_msg_att_media_gone on message_attachments unstamps the asset's remaining
--         carriers.
--     So an asset the 0318 rule would release always has an unstamped carrier left to release it.
--     change-set-0340.test.ts checks this: the 0336 body and this one, each run until no work is
--     left after each of the same events, end with the same messages, bodies and media released.
--   * o_media_checked (new, last): messages stamped by this call. The worker loops while any pass
--     fills its batch, this one included. A column added to RETURNS TABLE needs DROP and CREATE;
--     the grants are restated, as 0336's are.
--   * Every claim (passes a and b, and the media check) checks the picked keys' holds in a
--     MATERIALIZED CTE before joining messages, still in the claiming statement. Written as 0336
--     wrote it, inside the join, a nested loop could re-run the check per message row: 862 hold
--     checks for a batch of 10 in change-set-0340's bound test, on a database with dead rows
--     left by earlier tests (CI's verify-db hit the same with the 0336 body).
--   * The release reads the carriers of the batch's assets first, in a MATERIALIZED CTE, and
--     only then checks their holds, so message_purge_held() runs once per carrier: written in
--     0318's NOT EXISTS form, the hold check could be pushed into a scan of messages and run per
--     message (862 calls for a batch of 10 in change-set-0340's bound test).
--   * idx_msg_att_media (media_id): the release's "still carried" check and the trigger, and the
--     cascade from media_assets. idx_reports_message_subject (subject_id) WHERE subject_type =
--     'message': message_purge_held()'s report about the message had no index (its pair half
--     uses idx_reports_reported), so every hold check could read the whole table.
--   * Deleted messages with no media are stamped now; those with media are left to pass b, which
--     releases what the 0318 rule released (its first calls on a database with a backlog).
--
-- Run notes
--   * Safe to run a second time (IF NOT EXISTS, DROP ... IF EXISTS before each CREATE).
--   * Plain ALTER TABLE and CREATE INDEX before launch (1MM-DB-04 §10.3, first row; as 0213 and
--     0336). After launch an index on these tables needs the non-transactional path
--     (GAP-DB02-01 / GAP-DB04-04). The index on the partitioned parent covers every partition.
--   * The stamp is not in trg_messages_integrity's columns (body, deleted_at), so it does not fire.
--   * app_admin_api's column grants on messages (roles.sql) name the new column; the Drizzle model
--     (src/schema/messaging.ts) has it.
--   * Down: DROP FUNCTION purge_messages(int), then re-run 0336's definition and its grants; DROP
--     TRIGGER trg_msg_att_media_gone ON message_attachments; DROP FUNCTION
--     message_attachment_carriers_unstamp(); DROP INDEX IF EXISTS idx_messages_media_pending,
--     idx_msg_att_media, idx_reports_message_subject; ALTER TABLE messages DROP COLUMN
--     media_released_at.

ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_released_at timestamptz;
COMMENT ON COLUMN messages.media_released_at IS
  'When purge_messages() pass b checked this deleted message''s chat media for release (0340, P-1154); NULL until then, and again when an asset it carries needs a second look.';

-- The admin API reads every column of messages but the member-written body (roles.sql, by name):
-- this one too. roles.sql grants it as well, for a cluster whose roles come after the migrations.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_admin_api') THEN
    GRANT SELECT (media_released_at) ON messages TO app_admin_api;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_messages_media_pending ON messages (deleted_at)
  WHERE deleted_at IS NOT NULL AND media_released_at IS NULL;
COMMENT ON INDEX idx_messages_media_pending IS
  'purge_messages() pass b (0340, P-1154): deleted messages whose media is still to check, by deletion time.';

CREATE INDEX IF NOT EXISTS idx_msg_att_media ON message_attachments (media_id);
COMMENT ON INDEX idx_msg_att_media IS
  'The messages carrying a media asset: purge_messages() media release, trg_msg_att_media_gone and the cascade from media_assets (0340, P-1154).';

CREATE INDEX IF NOT EXISTS idx_reports_message_subject ON reports (subject_id)
  WHERE subject_type = 'message';
COMMENT ON INDEX idx_reports_message_subject IS
  'message_purge_held(): a report about this message (0340, P-1154). The pair half of its check uses idx_reports_reported.';

-- Deleted messages with no media have nothing to release.
UPDATE messages m SET media_released_at = now()
 WHERE m.deleted_at IS NOT NULL AND m.media_released_at IS NULL
   AND NOT EXISTS (SELECT 1 FROM message_attachments ma
                    WHERE ma.conversation_id = m.conversation_id AND ma.message_id = m.id
                      AND ma.message_created_at = m.created_at);

CREATE OR REPLACE FUNCTION message_attachment_carriers_unstamp()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  -- A carrier of an unreleased chat asset went: the asset's remaining carriers are checked again.
  UPDATE messages m SET media_released_at = NULL
    FROM message_attachments o JOIN media_assets a ON a.id = o.media_id
   WHERE o.media_id IN (SELECT g.media_id FROM gone g)
     AND a.kind IN ('chat_image', 'chat_voice')
     AND a.purge_reason IS DISTINCT FROM 'chat_released'
     AND m.conversation_id = o.conversation_id AND m.id = o.message_id
     AND m.created_at = o.message_created_at
     AND m.media_released_at IS NOT NULL;
  RETURN NULL;
END $$;
COMMENT ON FUNCTION message_attachment_carriers_unstamp() IS
  'trg_msg_att_media_gone: when a message carrying an unreleased chat asset goes, the asset''s other carriers lose their media_released_at stamp, so purge_messages() pass b checks them again (0340, P-1154).';
REVOKE ALL ON FUNCTION message_attachment_carriers_unstamp() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_msg_att_media_gone ON message_attachments;
CREATE TRIGGER trg_msg_att_media_gone AFTER DELETE ON message_attachments
  REFERENCING OLD TABLE AS gone FOR EACH STATEMENT
  EXECUTE FUNCTION message_attachment_carriers_unstamp();

DROP FUNCTION IF EXISTS purge_messages(int);
CREATE FUNCTION purge_messages(p_batch int)
RETURNS TABLE (o_deleted int, o_erased int, o_held int, o_client_ids int, o_failures int, o_off int,
               o_media_checked int)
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
  v_checked int := 0;
  v_media uuid[];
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

    WITH picked AS MATERIALIZED (
      -- 0340: the picked keys' holds are checked here, once each, before the join; inside the
      -- join a nested loop could re-run them per message row (P-1154).
      SELECT k.conversation_id, k.id, k.created_at
        FROM unnest(v_c, v_i, v_t) AS k(conversation_id, id, created_at)
       WHERE NOT message_purge_held(k.conversation_id, k.id)
    ), due AS (
      SELECT m.conversation_id, m.id, m.created_at
        FROM picked k
        JOIN messages m ON m.conversation_id = k.conversation_id AND m.id = k.id
                       AND m.created_at = k.created_at
       WHERE EXISTS (SELECT 1 FROM conversations c
                      WHERE c.id = k.conversation_id AND c.state = 'closed' AND c.closed_at <= v_cut)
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
    -- 0340: the chat media of messages deleted long enough ago is released for the media purge,
    -- unless a message that is not (deleted long enough ago and not held) still carries it; an
    -- asset released already is not taken again (the 0318 rule, unchanged). What changed is which
    -- messages are looked at: only those not yet checked (media_released_at IS NULL, walked on
    -- idx_messages_media_pending), at most one batch of them that are not held, each stamped
    -- once checked. A held one is passed over unstamped and looked at again on a later call (as
    -- the erase walk does). When an asset stays because another message still carries it, a
    -- carrier stamped earlier is unstamped, so it is checked again; the delete trigger on
    -- message_attachments does the same when a carrier goes. So an asset the 0318 rule would
    -- release always has an unstamped carrier left to release it.
    v_cut := now() - make_interval(days => (v_erase #>> '{}')::int);
    v_taken := 0;
    v_c := '{}';
    v_i := '{}';
    v_t := '{}';
    FOR v_row IN
      SELECT m.conversation_id, m.id, m.created_at FROM messages m
       WHERE m.deleted_at IS NOT NULL AND m.media_released_at IS NULL AND m.deleted_at <= v_cut
    LOOP
      IF NOT message_purge_held(v_row.conversation_id, v_row.id) THEN
        v_c := array_append(v_c, v_row.conversation_id);
        v_i := array_append(v_i, v_row.id);
        v_t := array_append(v_t, v_row.created_at);
        v_taken := v_taken + 1;
        EXIT WHEN v_taken >= p_batch;
      END IF;
    END LOOP;

    WITH picked AS MATERIALIZED (
      -- 0340: the picked keys' holds are checked here, once each, before the join; inside the
      -- join a nested loop could re-run them per message row (P-1154).
      SELECT k.conversation_id, k.id, k.created_at
        FROM unnest(v_c, v_i, v_t) AS k(conversation_id, id, created_at)
       WHERE NOT message_purge_held(k.conversation_id, k.id)
    ), due AS (
      SELECT m.conversation_id, m.id, m.created_at
        FROM picked k
        JOIN messages m ON m.conversation_id = k.conversation_id AND m.id = k.id
                       AND m.created_at = k.created_at
       WHERE m.deleted_at IS NOT NULL AND m.media_released_at IS NULL AND m.deleted_at <= v_cut
         FOR UPDATE OF m SKIP LOCKED
    ), carried AS (
      SELECT DISTINCT ma.media_id FROM message_attachments ma
        JOIN due d ON d.conversation_id = ma.conversation_id AND d.id = ma.message_id
                  AND d.created_at = ma.message_created_at
    ), carriers AS MATERIALIZED (
      -- Every message carrying one of those assets, read first (idx_msg_att_media) and
      -- materialised, so the hold check below runs on these rows only and is never pushed into a
      -- scan of messages (P-1154: the 0318 statement's plan could call it per deleted message).
      SELECT o.media_id, om.conversation_id, om.id, om.deleted_at
        FROM carried c
        JOIN message_attachments o ON o.media_id = c.media_id
        JOIN messages om ON om.conversation_id = o.conversation_id AND om.id = o.message_id
                        AND om.created_at = o.message_created_at
    ), kept AS MATERIALIZED (
      -- The 0318 rule: an asset stays while a message that is not (deleted long enough ago and
      -- not held) still carries it.
      SELECT DISTINCT k.media_id FROM carriers k
       WHERE NOT (k.deleted_at IS NOT NULL
                  AND k.deleted_at <= v_cut
                  AND NOT message_purge_held(k.conversation_id, k.id))
    ), released AS (
      UPDATE media_assets a
         SET purge_reason = 'chat_released', purge_after = LEAST(a.purge_after, now())
       WHERE a.id IN (SELECT media_id FROM carried)
         AND a.kind IN ('chat_image', 'chat_voice')
         AND a.purge_reason IS DISTINCT FROM 'chat_released'
         AND a.id NOT IN (SELECT media_id FROM kept)
      RETURNING a.id
    ), stamped AS (
      UPDATE messages x SET media_released_at = now() FROM due
       WHERE x.conversation_id = due.conversation_id AND x.id = due.id AND x.created_at = due.created_at
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM stamped)::int,
           (SELECT coalesce(array_agg(media_id), '{}'::uuid[]) FROM carried
             WHERE media_id NOT IN (SELECT id FROM released))
      INTO v_checked, v_media;
    -- An asset kept because another message still carries it: a carrier stamped earlier that now
    -- keeps it (held since, or the window lengthened) is unstamped, so it is checked again.
    -- The carriers are read first and materialised, as above.
    WITH carriers AS MATERIALIZED (
      SELECT om.conversation_id, om.id, om.created_at, om.deleted_at
        FROM message_attachments o
        JOIN media_assets a ON a.id = o.media_id
        JOIN messages om ON om.conversation_id = o.conversation_id AND om.id = o.message_id
                        AND om.created_at = o.message_created_at
       WHERE o.media_id = ANY (v_media)
         AND a.kind IN ('chat_image', 'chat_voice')
         AND a.purge_reason IS DISTINCT FROM 'chat_released'
         AND om.media_released_at IS NOT NULL
    )
    UPDATE messages x SET media_released_at = NULL
      FROM carriers k
     WHERE x.conversation_id = k.conversation_id AND x.id = k.id AND x.created_at = k.created_at
       AND NOT (k.deleted_at IS NOT NULL
                AND k.deleted_at <= v_cut
                AND NOT message_purge_held(k.conversation_id, k.id));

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

    WITH picked AS MATERIALIZED (
      -- 0340: the picked keys' holds are checked here, once each, before the join; inside the
      -- join a nested loop could re-run them per message row (P-1154).
      SELECT k.conversation_id, k.id, k.created_at
        FROM unnest(v_c, v_i, v_t) AS k(conversation_id, id, created_at)
       WHERE NOT message_purge_held(k.conversation_id, k.id)
    ), due AS (
      SELECT m.conversation_id, m.id, m.created_at
        FROM picked k
        JOIN messages m ON m.conversation_id = k.conversation_id AND m.id = k.id
                       AND m.created_at = k.created_at
       WHERE m.deleted_at IS NOT NULL AND m.body IS NOT NULL AND m.deleted_at <= v_cut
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

  RETURN QUERY SELECT v_deleted, v_erased, v_held, v_client, v_failures, v_off, v_checked;
END $$;
COMMENT ON FUNCTION purge_messages(int) IS
  'One batch of the message purge (messages.purge, MOD-08-WRK-04): messages of conversations closed chat.closed_purge_days ago deleted, bodies of messages deleted chat.deleted_erase_days ago erased, idempotency keys (chat and group posts, 0238) and failure rows past their retention deleted; held messages (message_purge_held) kept; rows claimed FOR UPDATE SKIP LOCKED; a key not set turns its pass off. The chat media of purged and erased messages that no kept message carries is released (purge_reason chat_released) for the media purge (0318). Each pass stops at one batch, and o_held counts the held rows it passed over on the way, up to one batch (0336). Pass b checks the media of at most one batch of deleted messages not yet checked (media_released_at) and stamps them; o_media_checked counts them (0340). Worker only. Migration 0093 (TRX-268); group post keys added by 0238 (P-0835, TRX-609); media release by 0318 (P-1054, TRX-830); bounded by its batch by 0336 (P-1148, TRX-922); media release bounded by 0340 (P-1154, TRX-928).';
REVOKE ALL ON FUNCTION purge_messages(int) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_worker') THEN
    GRANT EXECUTE ON FUNCTION purge_messages(int) TO app_worker;
  END IF;
END $$;
