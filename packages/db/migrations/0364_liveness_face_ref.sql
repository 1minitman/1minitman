-- 0364 · MOD-06 (P-1362; TRX-1137; GAP-MOD06-19): the AWS face template is indexed by the member API
-- when it reads a passed face check, inside AWS's window. Phase: expand; two columns, two definer
-- functions, one config key. The grants are in roles/roles.sql, which runs after every migration.
--
-- AWS keeps a Face Liveness session's data for three minutes: "a SessionId expires 3 minutes after
-- it's sent, making all Liveness data associated with the session (e.g., sessionID, reference
-- image, audit images, etc.) unavailable" (Rekognition API reference, CreateFaceLivenessSession).
-- A later worker job cannot rely on reading the reference image again, so the member API indexes
-- it (`IndexFaces`) in the same request that reads the passed result, and keeps only the
-- collection's FaceId, sealed, until the worker moves it into `face_templates` (coordinator,
-- 31 Dec 2026).
--
-- 1. `liveness_sessions.vendor_face_ref_enc` (bytea): the sealed FaceId of a passed session
--    (field cipher, bound to 'liveness_sessions.vendor_face_ref_enc' and the session id). Cleared
--    by liveness.template once the template is stored, and by liveness.purge (after DeleteFaces)
--    when it was never moved. Read by the worker alone, as face_templates' reference (TRX-199):
--    roles.sql takes the column away from both API roles.
-- 2. `liveness_sessions.face_index_failed_at` (timestamptz): set when AWS gave no reference image
--    or no face could be indexed. The session then completes as review with manual review asked,
--    never as a pass, and the worker raises one `job.failed` for it.
-- 3. `liveness_sessions.face_index_claimed_at` (timestamptz): the one request that may index the
--    session's face (review of #1295: two concurrent result reads must not both index). A claim
--    older than two minutes is free again (IndexFaces' timeout is at most 30 s; AWS's window three
--    minutes).
-- 4. `liveness_sessions.orphan_face_id` (text): a FaceId indexed at AWS but not recorded (the seal
--    or the recording transaction failed, or another request recorded first) whose inline
--    DeleteFaces also failed. The worker's liveness poller deletes it at AWS, clears it, and raises
--    one job.failed while it cannot. Worker reads only.
-- 5. Four definers for the member API (which has no UPDATE on liveness_sessions since 0088), each
--    with the 0007 actor guard, search_path pinned, PUBLIC revoked and EXECUTE for app_api only:
--      * claim_liveness_face(member, session) -> boolean: true for the member's own pending session
--        with no live claim, which it stamps; false otherwise.
--      * record_liveness_face(member, session, ref): the member's own passed session, ref not yet
--        set and no failure stamped; sets the sealed ref once.
--      * record_liveness_face_failed(member, session): the member's own session; stamps
--        face_index_failed_at once (a repeat changes nothing).
--      * record_liveness_face_orphan(member, session, face_id): the member's own session with no
--        orphan recorded; records the FaceId for the worker to delete.
-- 6. `vendors.aws.index_faces_timeout_ms`: IndexFaces' own timeout, apart from the other AWS calls'
--    `vendors.aws.timeout_ms` (coordinator, 31 Dec 2026). Seeded at that key's 5000.
--
-- Run notes
--   * Expand only: nullable columns, no rewrite; safe on a live database and to run a second time.
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0257.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts and the
--     migrations manifest.
--   * Down: drop the four functions and the four columns, delete the key.

ALTER TABLE liveness_sessions
  ADD COLUMN IF NOT EXISTS vendor_face_ref_enc bytea,
  ADD COLUMN IF NOT EXISTS face_index_failed_at timestamptz,
  ADD COLUMN IF NOT EXISTS face_index_claimed_at timestamptz,
  ADD COLUMN IF NOT EXISTS orphan_face_id text;
COMMENT ON COLUMN liveness_sessions.vendor_face_ref_enc IS
  'Sealed FaceId of a passed AWS face check, indexed by the member API inside AWS''s 3-minute window; moved into face_templates by liveness.template, deleted at AWS by liveness.purge if never moved. Worker reads only (TRX-199). Migration 0364 (TRX-1137).';
COMMENT ON COLUMN liveness_sessions.face_index_failed_at IS
  'When AWS gave no reference image or no face could be indexed: the session completes as review with manual review asked, never as a pass; the worker raises one job.failed. Migration 0364 (TRX-1137).';

COMMENT ON COLUMN liveness_sessions.face_index_claimed_at IS
  'When the one member API request that may index this session''s face claimed it (claim_liveness_face); free again after two minutes. Migration 0364 (TRX-1137).';
COMMENT ON COLUMN liveness_sessions.orphan_face_id IS
  'An AWS FaceId indexed for this session but never recorded, whose inline deletion failed: the liveness poller deletes it at AWS and clears it, raising one job.failed while it cannot. Worker reads only. Migration 0364 (TRX-1137).';

CREATE OR REPLACE FUNCTION claim_liveness_face(p_member uuid, p_session uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_claimed boolean;
BEGIN
  -- 0007 actor guard (see the header of 0007).
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM public.liveness_sessions s WHERE s.id = p_session AND s.user_id = p_member FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'face check session not found' USING ERRCODE = 'P0002';
  END IF;
  UPDATE public.liveness_sessions SET face_index_claimed_at = now()
   WHERE id = p_session AND status = 'pending'
     AND (face_index_claimed_at IS NULL OR face_index_claimed_at < now() - interval '2 minutes')
  RETURNING true INTO v_claimed;
  RETURN coalesce(v_claimed, false);
END $$;
COMMENT ON FUNCTION claim_liveness_face(uuid, uuid) IS 'Claims the indexing of the member''s own pending face check session''s face: true for the one caller with no live claim (two minutes), false otherwise. 0007 actor guard. Migration 0364 (TRX-1137).';
REVOKE ALL ON FUNCTION claim_liveness_face(uuid, uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION record_liveness_face_orphan(p_member uuid, p_session uuid, p_face_id text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_orphan text;
BEGIN
  -- 0007 actor guard (see the header of 0007).
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  IF p_face_id IS NULL OR length(p_face_id) = 0 THEN
    RAISE EXCEPTION 'face id required' USING ERRCODE = '22023';
  END IF;
  SELECT s.orphan_face_id INTO v_orphan FROM public.liveness_sessions s
   WHERE s.id = p_session AND s.user_id = p_member FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'face check session not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_orphan IS NOT NULL AND v_orphan <> p_face_id THEN
    RAISE EXCEPTION 'another unrecorded face is waiting' USING ERRCODE = '55000';
  END IF;
  UPDATE public.liveness_sessions SET orphan_face_id = p_face_id WHERE id = p_session;
END $$;
COMMENT ON FUNCTION record_liveness_face_orphan(uuid, uuid, text) IS 'Records an AWS FaceId indexed for the member''s own session but never kept, for the worker to delete at AWS. 0007 actor guard. Migration 0364 (TRX-1137).';
REVOKE ALL ON FUNCTION record_liveness_face_orphan(uuid, uuid, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION record_liveness_face(p_member uuid, p_session uuid, p_ref bytea)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_status verification_result_t; v_ref bytea; v_failed timestamptz;
BEGIN
  -- 0007 actor guard (see the header of 0007).
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  IF p_ref IS NULL OR length(p_ref) = 0 THEN
    RAISE EXCEPTION 'face reference required' USING ERRCODE = '22023';
  END IF;
  SELECT s.status, s.vendor_face_ref_enc, s.face_index_failed_at INTO v_status, v_ref, v_failed
    FROM public.liveness_sessions s
   WHERE s.id = p_session AND s.user_id = p_member FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'face check session not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_status <> 'pass' OR v_ref IS NOT NULL OR v_failed IS NOT NULL THEN
    RAISE EXCEPTION 'face reference already recorded or not a pass' USING ERRCODE = '55000';
  END IF;
  UPDATE public.liveness_sessions SET vendor_face_ref_enc = p_ref WHERE id = p_session;
END $$;
COMMENT ON FUNCTION record_liveness_face(uuid, uuid, bytea) IS 'Stores the sealed AWS FaceId of the member''s own passed face check session, once (no failure stamped). 0007 actor guard. Migration 0364 (TRX-1137).';
REVOKE ALL ON FUNCTION record_liveness_face(uuid, uuid, bytea) FROM PUBLIC;

CREATE OR REPLACE FUNCTION record_liveness_face_failed(p_member uuid, p_session uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  -- 0007 actor guard (see the header of 0007).
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM public.liveness_sessions s WHERE s.id = p_session AND s.user_id = p_member FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'face check session not found' USING ERRCODE = 'P0002';
  END IF;
  UPDATE public.liveness_sessions SET face_index_failed_at = now()
   WHERE id = p_session AND face_index_failed_at IS NULL;
END $$;
COMMENT ON FUNCTION record_liveness_face_failed(uuid, uuid) IS 'Stamps face_index_failed_at on the member''s own face check session (no reference image or no face indexed); a repeat changes nothing. 0007 actor guard. Migration 0364 (TRX-1137).';
REVOKE ALL ON FUNCTION record_liveness_face_failed(uuid, uuid) FROM PUBLIC;

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('vendors.aws.index_faces_timeout_ms', '5000', 'int',
   'Milliseconds one AWS IndexFaces call (the face template of a passed face check) may take before it fails and the check goes to manual review',
   false, 'TRX-1137', 500, 30000, 'ms', 'vendors')
ON CONFLICT (key) DO NOTHING;
