-- 0094 · MOD-08-WRK-02 (P-0473; TRX-269; GAP-MOD08-45, GAP-MOD08-46): the intro purge behind the
-- `intro.audio.purge` job, as ruled by api-coordinator on 13 Dec 2026. Phase: expand. Three
-- functions are added; no table changes. The job row `intro.audio.purge` (daily) is the baseline's.
--
-- An intro message (text or voice note) is kept 30 days unless both members kept talking
-- (intro_messages.kept, set by decide_intro() and skip_intro()); send_intro_message() sets
-- delete_after from intro.audio_retention_days for both kinds. Past delete_after and not kept, the
-- row goes, and for a voice note its voice_intro media asset and that asset's object go with it.
--
-- 1. intro_purge_held(session, media): true while an intro message must be kept. It fails closed:
--    any of these keeps it.
--      * a legal hold (live or pending approval: has_legal_hold) on either member of the session,
--        or on a conversation opened from it;
--      * a report by one member of the pair about the other (any subject) that is unresolved
--        (open, triaged, in_review), under a legal hold itself, or asked for messages
--        (include_messages) while no message snapshot was frozen for it (report_evidence);
--      * a report about the voice note's media asset (subject media), or evidence or an appeal
--        that points at that asset (report_evidence, appeal_evidence).
-- 2. claim_intro_purge(batch): locks up to `batch` due rows (not kept, delete_after passed, not
--    held) with FOR UPDATE SKIP LOCKED, so two runs never take the same rows, and returns one row:
--    their ids, the storage keys of their voice_intro assets that no unclaimed row points at (the
--    assets stay locked until commit, so no new row can point at one), and the held rows passed
--    over (counted up to one batch).
--    The worker deletes the objects while the locks are held, then calls
-- 3. finish_intro_purge(ids): in the same transaction, deletes those rows again checked (not kept,
--    due, not held) and the voice_intro assets they pointed at, unless another row still points
--    at one. Returns the rows and assets deleted.
--    Should the commit fail after the objects are gone, the rows stay and the next run takes them
--    again: deleting an object that is not there succeeds. A hold placed between the two steps
--    keeps the row (and its asset row), though its object is already gone: the objects cannot be
--    deleted inside the transaction.
--    EXECUTE on 2 and 3: app_worker only (roles.sql). 1 has no EXECUTE grant.
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: EXECUTE on the two worker functions is
--     granted there.
--   * Safe to run a second time.

-- ---------------------------------------------------------------------------------------------
-- 1. intro_purge_held()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION intro_purge_held(p_session uuid, p_media uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM intro_sessions s
     WHERE s.id = p_session
       AND (has_legal_hold('user', s.user_a)
            OR has_legal_hold('user', s.user_b)
            OR EXISTS (SELECT 1 FROM conversations c
                        WHERE c.intro_session_id = s.id
                          AND has_legal_hold('conversation', c.id))
            OR EXISTS (
              SELECT 1 FROM reports r
               WHERE r.reported_user_id IN (s.user_a, s.user_b)
                 AND r.reporter_id IN (s.user_a, s.user_b)
                 AND (r.status IN ('open', 'triaged', 'in_review')
                      OR has_legal_hold('report', r.id)
                      OR (r.include_messages
                          AND NOT EXISTS (SELECT 1 FROM report_evidence e
                                           WHERE e.report_id = r.id AND e.kind = 'message_snapshot')))))
  )
  OR (p_media IS NOT NULL
      AND (EXISTS (SELECT 1 FROM reports r WHERE r.subject_type = 'media' AND r.subject_id = p_media)
           OR EXISTS (SELECT 1 FROM report_evidence e WHERE e.media_id = p_media)
           OR EXISTS (SELECT 1 FROM appeal_evidence a WHERE a.media_id = p_media)));
$$;
COMMENT ON FUNCTION intro_purge_held(uuid, uuid) IS
  'True while the intro purge must keep an intro message: a legal hold on either member or a conversation opened from the session; a report between the pair that is unresolved, held, or still missing its message snapshot; or a report, evidence or appeal pointing at its voice note. Fails closed. Migration 0094 (TRX-269).';
REVOKE ALL ON FUNCTION intro_purge_held(uuid, uuid) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 2. claim_intro_purge()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION claim_intro_purge(p_batch int)
RETURNS TABLE (o_ids uuid[], o_storage_keys text[], o_held int)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_held int;
  v_ids uuid[];
  v_keys text[];
BEGIN
  IF p_batch IS NULL OR p_batch < 1 OR p_batch > 1000 THEN
    RAISE EXCEPTION 'batch out of range' USING ERRCODE = '22023';
  END IF;
  SELECT count(*)::int INTO v_held FROM (
    SELECT 1 FROM intro_messages im
     WHERE NOT im.kept AND im.delete_after <= now()
       AND intro_purge_held(im.intro_session_id, im.media_id)
     LIMIT p_batch) h;
  SELECT coalesce(array_agg(d.id), '{}'::uuid[]) INTO v_ids FROM (
    SELECT im.id
      FROM intro_messages im
     WHERE NOT im.kept
       AND im.delete_after <= now()
       AND NOT intro_purge_held(im.intro_session_id, im.media_id)
     ORDER BY im.delete_after
     LIMIT p_batch
       FOR UPDATE OF im SKIP LOCKED) d;
  -- The claimed rows' voice_intro assets are locked (in id order) until the transaction ends, so
  -- no new intro message can point at one meanwhile (its foreign-key check waits). The keys are
  -- read by a second statement, with a snapshot taken after the locks are held: a send that
  -- pointed a row at an asset and committed while this waited for the lock is seen there.
  PERFORM 1
     FROM media_assets m
    WHERE m.kind = 'voice_intro'
      AND m.id IN (SELECT im.media_id FROM intro_messages im WHERE im.id = ANY (v_ids))
    ORDER BY m.id
      FOR UPDATE OF m;
  -- A key is returned only when no unclaimed row points at the asset: the same rule
  -- finish_intro_purge uses to delete the asset row, so an object is never deleted while a row
  -- still needs it.
  SELECT coalesce(array_agg(m.storage_key ORDER BY m.storage_key), '{}'::text[]) INTO v_keys
    FROM media_assets m
   WHERE m.kind = 'voice_intro'
     AND m.storage_key IS NOT NULL
     AND m.id IN (SELECT im.media_id FROM intro_messages im WHERE im.id = ANY (v_ids))
     AND NOT EXISTS (SELECT 1 FROM intro_messages o
                      WHERE o.media_id = m.id AND NOT (o.id = ANY (v_ids)));
  RETURN QUERY SELECT v_ids, v_keys, v_held;
END $$;
COMMENT ON FUNCTION claim_intro_purge(int) IS
  'intro.audio.purge, step 1 (MOD-08-WRK-02, migration 0094, TRX-269): locks up to p_batch due intro messages (not kept, past delete_after, not held) with FOR UPDATE SKIP LOCKED and returns one row: their ids, the storage keys of their voice_intro assets that no unclaimed intro message points at (the assets locked until commit), and the held rows passed over (up to one batch). The worker deletes the objects, then calls finish_intro_purge() in the same transaction. app_worker only.';
REVOKE ALL ON FUNCTION claim_intro_purge(int) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 3. finish_intro_purge()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION finish_intro_purge(p_ids uuid[])
RETURNS TABLE (o_messages int, o_media int)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_messages int;
  v_media int;
BEGIN
  IF p_ids IS NULL OR cardinality(p_ids) > 1000 THEN
    RAISE EXCEPTION 'ids out of range' USING ERRCODE = '22023';
  END IF;
  WITH gone AS (
    DELETE FROM intro_messages im
     WHERE im.id = ANY (p_ids)
       AND NOT im.kept
       AND im.delete_after <= now()
       AND NOT intro_purge_held(im.intro_session_id, im.media_id)
    RETURNING im.id, im.media_id
  ), assets AS (
    DELETE FROM media_assets m
     WHERE m.id IN (SELECT g.media_id FROM gone g WHERE g.media_id IS NOT NULL)
       AND m.kind = 'voice_intro'
       AND NOT EXISTS (SELECT 1 FROM intro_messages o
                        WHERE o.media_id = m.id AND o.id NOT IN (SELECT g.id FROM gone g))
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM gone)::int, (SELECT count(*) FROM assets)::int
    INTO v_messages, v_media;
  RETURN QUERY SELECT v_messages, v_media;
END $$;
COMMENT ON FUNCTION finish_intro_purge(uuid[]) IS
  'intro.audio.purge, step 2 (MOD-08-WRK-02, migration 0094, TRX-269): deletes the claimed intro messages, checked again (not kept, due, not held), and the voice_intro assets they pointed at unless another row still does. Returns the rows and assets deleted. app_worker only.';
REVOKE ALL ON FUNCTION finish_intro_purge(uuid[]) FROM PUBLIC;
