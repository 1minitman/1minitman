-- 0114 · MOD-04-WRK-followup-evidence-unattached-purge (P-0505; TRX-294; closes GAP-MOD04-28;
-- coordinator 14 Dec 2026). Phase: expand. An evidence upload (an ID for an age check, an appeal's
-- screenshot, a report's screenshot; P-0503) that nothing ever attached stays `active` in
-- `originals` for good, and an unattached ID document is privacy-sensitive. The worker job
-- `media.evidence_purge` deletes its object, then its row, once it is older than an owner-set
-- number of days.
--
-- 1. `media.evidence_unattached_days` (int, not public, days 1-3650): seeded 7, the owner's
--    decision of 14 Dec 2026 (relayed by api-coordinator). Set back to not set (JSON null), the job
--    purges nothing.
-- 2. `worker_jobs` row `media.evidence_purge`, daily at 04:10. Destructive, so never run on demand.
-- 3. claim_unattached_evidence(p_before, p_batch, p_only): locks up to p_batch evidence assets in
--    any state created before p_before (each state listed: `quarantine` and `processing` too, as
--    media.process finishes in minutes, so an upload still there after the configured days was
--    abandoned; no other job removes abandoned member uploads) and
--    referenced by nothing, with FOR UPDATE OF m SKIP LOCKED, and returns their ids and storage
--    keys. Every table with a foreign key to media_assets is listed by name below (no catalogue
--    lookup at run time); change-set-0114.test.ts compares this list with pg_constraint, so a
--    reference added later fails the test before it can be purged around. A member under a live
--    legal hold keeps their uploads. p_only narrows the claim to those ids (tests share a
--    database); NULL means every asset.
--      22023 batch out of range (1-1000) or p_before NULL
-- 4. finish_evidence_purge(p_ids, p_before): in the same transaction, after the worker has
--    deleted the objects, deletes those rows checked again (kind, state, age, no reference, no
--    hold), so a reference added between the two steps keeps its row. Returns the rows deleted.
--      22023 ids NULL or more than 1000, or p_before NULL
--    The worker deletes the object before the row: a run that stops in between finds the row
--    again and deleting a missing object succeeds. A row kept by the re-check has lost its object;
--    that needs a reference to appear within one batch, inside the transaction that claimed it.
--
-- The references (the media_assets foreign keys on this tree, in table order):
--   age_verification_requests.media_id, appeal_evidence.media_id, groups.avatar_media_id,
--   intro_messages.media_id, message_attachments.media_id, profile_media.media_id,
--   profile_media_removed_hides.media_id, prompt_answers.media_id, report_evidence.media_id.
-- Plus, not a foreign key: a report about the asset itself (`reports.subject_type = 'media'`).
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse the new row (as for 0007).
--   * EXECUTE on both functions is granted to app_worker alone, in roles/roles.sql.
--   * Safe to run a second time.
--   * Down: drop the two functions, the job row and the key.

-- 1 ------------------------------------------------------------------------------------------
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('media.evidence_unattached_days', '7', 'int',
   'Days after which an evidence upload that no age check, appeal or report uses is deleted with its file (owner decision 14 Dec 2026: 7; not set: nothing is deleted)',
   false, 'GAP-MOD04-28, P-0505', 1, 3650, 'days', 'presence')
ON CONFLICT (key) DO NOTHING;

-- 2 ------------------------------------------------------------------------------------------
INSERT INTO worker_jobs (name, schedule, description, module, run_now_allowed, is_destructive, source_ref, cron) VALUES
 ('media.evidence_purge', 'daily',
  'Delete evidence uploads no age check, appeal or report uses, older than media.evidence_unattached_days, with their file',
  'A13', false, true, 'GAP-MOD04-28, P-0505', '10 4 * * *')
ON CONFLICT (name) DO NOTHING;

-- 3 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION evidence_purge_unreferenced(p_media uuid, p_user uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT NOT EXISTS (SELECT 1 FROM age_verification_requests r WHERE r.media_id = p_media)
     AND NOT EXISTS (SELECT 1 FROM appeal_evidence e WHERE e.media_id = p_media)
     AND NOT EXISTS (SELECT 1 FROM groups g WHERE g.avatar_media_id = p_media)
     AND NOT EXISTS (SELECT 1 FROM intro_messages i WHERE i.media_id = p_media)
     AND NOT EXISTS (SELECT 1 FROM message_attachments a WHERE a.media_id = p_media)
     AND NOT EXISTS (SELECT 1 FROM profile_media pm WHERE pm.media_id = p_media)
     AND NOT EXISTS (SELECT 1 FROM profile_media_removed_hides h WHERE h.media_id = p_media)
     AND NOT EXISTS (SELECT 1 FROM prompt_answers pa WHERE pa.media_id = p_media)
     AND NOT EXISTS (SELECT 1 FROM report_evidence re WHERE re.media_id = p_media)
     AND NOT EXISTS (SELECT 1 FROM reports rp WHERE rp.subject_type = 'media' AND rp.subject_id = p_media)
     AND NOT has_legal_hold('user', p_user)
$$;
COMMENT ON FUNCTION evidence_purge_unreferenced(uuid, uuid) IS
  'media.evidence_purge (P-0505, migration 0114): true when no age check, appeal, group, intro, chat attachment, profile slot, prompt answer, report evidence or report about the asset points at it, and its member has no live legal hold. Every media_assets foreign key is listed by name; change-set-0114.test.ts holds the list against pg_constraint. Called by the two functions below only.';
REVOKE ALL ON FUNCTION evidence_purge_unreferenced(uuid, uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION claim_unattached_evidence(p_before timestamptz, p_batch int, p_only uuid[] DEFAULT NULL)
RETURNS TABLE (o_id uuid, o_storage_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF p_before IS NULL OR p_batch IS NULL OR p_batch < 1 OR p_batch > 1000 THEN
    RAISE EXCEPTION 'batch out of range' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT m.id, m.storage_key
      FROM media_assets m
     WHERE m.kind = 'evidence'
       AND m.status IN ('quarantine', 'processing', 'active', 'hidden', 'rejected', 'deleted')
       AND m.created_at < p_before
       AND (p_only IS NULL OR m.id = ANY (p_only))
       AND evidence_purge_unreferenced(m.id, m.user_id)
     ORDER BY m.created_at, m.id
     LIMIT p_batch
       FOR UPDATE OF m SKIP LOCKED;
END $$;
COMMENT ON FUNCTION claim_unattached_evidence(timestamptz, int, uuid[]) IS
  'media.evidence_purge, step 1 (P-0505, migration 0114): locks up to p_batch evidence assets in any listed state (abandoned quarantine and processing uploads included), created before p_before, that nothing references (evidence_purge_unreferenced), FOR UPDATE SKIP LOCKED, and returns their ids and storage keys. p_only narrows to those ids (tests). app_worker only.';
REVOKE ALL ON FUNCTION claim_unattached_evidence(timestamptz, int, uuid[]) FROM PUBLIC;

-- 4 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION finish_evidence_purge(p_ids uuid[], p_before timestamptz)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_deleted int;
BEGIN
  IF p_ids IS NULL OR cardinality(p_ids) > 1000 OR p_before IS NULL THEN
    RAISE EXCEPTION 'ids out of range' USING ERRCODE = '22023';
  END IF;
  WITH gone AS (
    DELETE FROM media_assets m
     WHERE m.id = ANY (p_ids)
       AND m.kind = 'evidence'
       AND m.status IN ('quarantine', 'processing', 'active', 'hidden', 'rejected', 'deleted')
       AND m.created_at < p_before
       AND evidence_purge_unreferenced(m.id, m.user_id)
    RETURNING 1
  )
  SELECT count(*)::int INTO v_deleted FROM gone;
  RETURN v_deleted;
END $$;
COMMENT ON FUNCTION finish_evidence_purge(uuid[], timestamptz) IS
  'media.evidence_purge, step 2 (P-0505, migration 0114): deletes the claimed evidence rows checked again (kind, state, age, no reference, no hold) after the worker deleted their objects, in the same transaction. Returns the rows deleted. app_worker only.';
REVOKE ALL ON FUNCTION finish_evidence_purge(uuid[], timestamptz) FROM PUBLIC;
