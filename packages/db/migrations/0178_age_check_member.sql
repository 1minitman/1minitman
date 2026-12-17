-- 0178 · MOD-09-API-05 (P-0502; TRX-291; GAP-MOD09-02, GAP-MOD09-61; coordinator 14 Dec 2026).
-- Phase: expand. The member's side of the age check: they send their ID through a guarded
-- definer, and they read only their own requests.
--
-- 1. `submit_age_check(p_member, p_media, p_bell_title)`: SECURITY DEFINER with the 0007 actor
--    guard, a pinned search path, not executable by PUBLIC. Under the member's media lock it checks
--    that the media is the member's own `evidence`, live and `active` (processed: the clean copy in
--    `originals`, P-0503), and that the member's newest request is open and not yet sent. It sets
--    `media_id` and `submitted_at`; the request's case goes back to `claimed` by the admin who
--    asked when that admin is still active and holds `cases.claim`, else to `queued`; and that
--    admin's bell rings either way (`case.age_check_submitted`, the title the API passes). One
--    transaction. Refusals are coded for the API: MP101 no such media (404), MP102 not processed
--    (409 media_not_ready), MP103 no open request (409 illegal_state), MP104 an ID already sent
--    (409 already_requested).
--
-- 2. Row-level security on `age_verification_requests`: the member API reads its own rows only
--    (`age_check_member_read`). The admin API and the worker log in with BYPASSRLS. The member API
--    holds no INSERT, UPDATE or DELETE and reads only the columns the member is shown (roles.sql).
--
-- Run notes
--   * Catalogue changes and a function; no table rewrite.
--   * Safe to run a second time.
--   * Down: drop the function and the policy, disable RLS on the table, re-run roles.sql from the
--     previous release.

-- 1 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION submit_age_check(p_member uuid, p_media uuid, p_bell_title text)
RETURNS TABLE (status text, due_at timestamptz, submitted_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r age_verification_requests%ROWTYPE;
  m record;
  v_back_to_asker boolean;
BEGIN
  -- 0007 actor guard (see that file's header).
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  -- The member's media lock, as the media and slot writers take it.
  PERFORM pg_advisory_xact_lock(hashtextextended('media:' || p_member::text, 0));

  SELECT a.status::text AS status, a.kind::text AS kind INTO m
    FROM media_assets a
   WHERE a.id = p_media AND a.user_id = p_member AND a.deleted_at IS NULL;
  IF NOT FOUND OR m.kind <> 'evidence' THEN
    RAISE EXCEPTION 'no such evidence' USING ERRCODE = 'MP101';
  END IF;
  IF m.status <> 'active' THEN
    RAISE EXCEPTION 'evidence not processed' USING ERRCODE = 'MP102';
  END IF;

  SELECT * INTO r FROM age_verification_requests
   WHERE user_id = p_member ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE;
  IF NOT FOUND OR r.status <> 'open' THEN
    RAISE EXCEPTION 'no open age check' USING ERRCODE = 'MP103';
  END IF;
  IF r.submitted_at IS NOT NULL THEN
    RAISE EXCEPTION 'an ID is already waiting for review' USING ERRCODE = 'MP104';
  END IF;

  UPDATE age_verification_requests
     SET media_id = p_media, submitted_at = now()
   WHERE id = r.id
   RETURNING * INTO r;

  IF r.case_id IS NOT NULL THEN
    v_back_to_asker := r.requested_by IS NOT NULL AND EXISTS (
      SELECT 1 FROM admin_users u
       WHERE u.id = r.requested_by AND u.status = 'active'
         AND EXISTS (SELECT 1 FROM v_admin_effective_permissions p
                      WHERE p.admin_id = u.id AND p.permission_key = 'cases.claim'));
    UPDATE moderation_cases
       SET status = CASE WHEN v_back_to_asker THEN 'claimed' ELSE 'queued' END::case_status_t,
           claimed_by = CASE WHEN v_back_to_asker THEN r.requested_by END,
           claimed_at = CASE WHEN v_back_to_asker THEN now() END
     WHERE id = r.case_id AND moderation_cases.status = 'awaiting_member';
    IF r.requested_by IS NOT NULL THEN
      INSERT INTO admin_notifications (admin_id, type, priority, title, link, dedupe_key)
      VALUES (r.requested_by, 'case.age_check_submitted', 2, left(p_bell_title, 120),
              '/safety/cases/' || r.case_id::text, 'age-check-submitted:' || r.id::text)
      ON CONFLICT (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING;
    END IF;
  END IF;

  RETURN QUERY SELECT r.status, r.due_at, r.submitted_at;
END $$;
REVOKE EXECUTE ON FUNCTION submit_age_check(uuid, uuid, text) FROM PUBLIC;
COMMENT ON FUNCTION submit_age_check(uuid, uuid, text) IS 'The member sends their ID for an open age check (rule 19, GAP-MOD09-02, TRX-291, migration 0178): own processed evidence only; the case goes back to the admin who asked (still active, holding cases.claim) or to the queue, and that admin''s bell rings. MP101 to MP104 are the coded refusals.';

-- 2 ------------------------------------------------------------------------------------------
ALTER TABLE age_verification_requests ENABLE ROW LEVEL SECURITY;
-- The policy names app_api. CI migrates a clean database before the roles exist, so it is made
-- here only where the role exists; roles.sql makes it on a fresh cluster when it is missing.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    DROP POLICY IF EXISTS age_check_member_read ON age_verification_requests;
    EXECUTE 'CREATE POLICY age_check_member_read ON age_verification_requests '
            'FOR SELECT TO app_api USING (user_id = app_current_user_id())';
  END IF;
END $$;
