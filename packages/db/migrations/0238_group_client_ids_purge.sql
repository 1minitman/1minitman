-- 0238 · MOD-12-followup (P-0835; TRX-609; GAP-MOD12-14), as ruled by api-coordinator on 22 Dec
-- 2026. Phase: expand; one function replaced, no table change.
--
-- `group_message_client_ids` (0134, GAP-MOD12-03) keeps a group post's idempotency key "7 days, as
-- message_client_ids" by its comment, but nothing deleted it. `purge_messages()` (0093, the
-- `messages.purge` job's definer) already deletes `message_client_ids` older than
-- `chat.client_ids_retention_days` in its pass c; this replaces it with a pass c2 right after,
-- on the same key, the same batch and the same FOR UPDATE SKIP LOCKED claim, deleting group post
-- keys as well.
--
-- Against the latest prior body (0093; no later migration redefines purge_messages): pass c2
-- added inside pass c's branch (so a key that is not set turns both off, counted once in o_off),
-- its rows counted into o_client_ids with pass c's, so the result's columns and the worker job
-- that reads them are unchanged; the comment names 0238. Signature, return type, SECURITY
-- DEFINER, search_path and every other pass are as 0093 wrote them. EXECUTE stays app_worker's
-- only (roles.sql), PUBLIC revoked again here.
--
-- Run notes
--   * Run `pnpm db:roles` afterwards, as after every migration.
--   * Safe to run a second time.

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
  'One batch of the message purge (messages.purge, MOD-08-WRK-04): messages of conversations closed chat.closed_purge_days ago deleted, bodies of messages deleted chat.deleted_erase_days ago erased, idempotency keys (chat and group posts, 0238) and failure rows past their retention deleted; held messages (message_purge_held) kept; rows claimed FOR UPDATE SKIP LOCKED; a key not set turns its pass off. Worker only. Migration 0093 (TRX-268); group post keys added by 0238 (P-0835, TRX-609).';
REVOKE ALL ON FUNCTION purge_messages(int) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_worker') THEN
    GRANT EXECUTE ON FUNCTION purge_messages(int) TO app_worker;
  END IF;
END $$;
