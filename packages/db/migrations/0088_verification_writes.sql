-- 0088 · MOD-06-DB-followup-verification-writes (P-0470; TRX-263; closes GAP-MOD06-28), as ruled by
-- api-coordinator on 12 Dec 2026. Phase: expand; three functions, one trigger function replaced, two
-- policies dropped, one policy tightened. The grants are in roles/roles.sql, which runs after every
-- migration.
--
-- Since 0077 the member API (app_api) wrote the face check's result (`liveness_sessions.status`,
-- `completed_at`, `sent_to_manual_review`), the phone step's and the face check's result rows
-- (`verification_records`) and the submit's review deadline (`badge_applications.sla_due_at`) itself,
-- in the member's transaction, bounded only to the member's own rows. Now:
--
-- 1. The member API loses UPDATE on `liveness_sessions` and INSERT on `verification_records`
--    (roles.sql); a member inserts only a new face-check session, with the columns the face check
--    writes (user_id, vendor, vendor_session_id, attempt_no, badge_application_id). 0077's
--    `liveness_sessions_own_update` and `verification_records_own_add` policies are dropped: no
--    member command reaches them any more. 0077's bounds trigger on `liveness_sessions` stays: it
--    also bounds the definers below, which run with the member context set.
-- 2. Three definer functions carry the writes the stores still make, each with the 0007 actor guard
--    (0007's header: a member context must name the member the call is about; with no member context
--    only a login with BYPASSRLS or the owner may call), search_path pinned and EXECUTE for app_api
--    only (PUBLIC revoked here, granted in roles.sql). Each writes what the store wrote before:
--      * record_liveness_result(member, session, status): the session is the member's own and still
--        pending; it sets status (pass, fail or review) and completed_at = now(), once.
--      * request_liveness_manual_review(member, session): the session is the member's own; it sets
--        sent_to_manual_review = true (repeating it changes nothing).
--      * record_verification(member, kind, vendor, vendor_ref, attempt_no, result, score,
--        application): one verification_records row of the member, returning its id. Only the kinds
--        the member API records: phone (the badge phone step), liveness and manual_review (the face
--        check). The application, if given, is the member's own. A liveness or manual_review row
--        names the member's own session (vendor and vendor_ref = the session's vendor and
--        vendor_session_id, the same attempt_no): a liveness row carries the result already recorded
--        on that session, a manual_review row a pending result on a session sent to manual review.
--    Refusals (SQLSTATE · message):
--      42501 · actor mismatch                     a member context naming another member (guard)
--      42501 · member context required            no member context, on a login without BYPASSRLS
--                                                 that does not own the function (guard)
--      P0002 · face check session not found       no such session, or another member's
--      55000 · face check result already recorded the session is no longer pending (a second result)
--      22023 · face check result must be pass, fail or review
--      0A000 · verification kind not recorded by the member API  (email, face_match, carrier)
--      23503 · badge application not found        the application is missing or another member's
--      23514 · verification record does not match the face check session
-- 3. badge_applications_member_bounds() keeps 0077's two checks and now computes the review deadline:
--    when the status moves from draft or needs_fix to submitted, sla_due_at = now() + `badge.sla_hours`
--    hours (baseline key, seeded 24; a value that is not a whole number of at least 1 counts as 24, as
--    the submission store's slaHoursOf() reads it). With a member context it always does; with none
--    (worker, console, owner), only when the caller left sla_due_at unchanged. The member API loses
--    UPDATE on sla_due_at (roles.sql).
-- 4. liveness_sessions_own_add: a member's new session names no application or the member's own
--    (the column is migration 0059's, which runs before this file).
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: the revokes and the EXECUTE grants live there.
--   * Every statement is safe to run a second time.
--   * A row lock (SELECT ... FOR UPDATE) needs UPDATE privilege, so the member API can no longer lock
--     a face-check session row: the face check store serialises a member's transactions with a
--     transaction-scoped advisory lock instead (store switch), and the definers lock the row
--     themselves.
--   * The stores switch to the functions in the same pull request once the face check, phone step and
--     submission stores are on develop; until then nothing on develop writes these tables.

-- ---------------------------------------------------------------------------------------------
-- 1 and 4. Policies: no member update of sessions, no member insert of records; a new session names
-- no application or the member's own.
-- ---------------------------------------------------------------------------------------------
DROP POLICY IF EXISTS liveness_sessions_own_update ON liveness_sessions;
DROP POLICY IF EXISTS verification_records_own_add ON verification_records;
DROP POLICY IF EXISTS liveness_sessions_own_add ON liveness_sessions;
CREATE POLICY liveness_sessions_own_add ON liveness_sessions FOR INSERT
  WITH CHECK (user_id = app_current_user_id() AND status = 'pending'
              AND (badge_application_id IS NULL
                   OR EXISTS (SELECT 1 FROM badge_applications b
                               WHERE b.id = liveness_sessions.badge_application_id
                                 AND b.user_id = app_current_user_id())));

-- ---------------------------------------------------------------------------------------------
-- 2. The definer write paths.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION record_liveness_result(p_member uuid, p_session uuid, p_status verification_result_t)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_status verification_result_t;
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
  IF p_status IS NULL OR p_status NOT IN ('pass', 'fail', 'review') THEN
    RAISE EXCEPTION 'face check result must be pass, fail or review' USING ERRCODE = '22023';
  END IF;
  SELECT s.status INTO v_status FROM public.liveness_sessions s
   WHERE s.id = p_session AND s.user_id = p_member FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'face check session not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_status <> 'pending' THEN
    RAISE EXCEPTION 'face check result already recorded' USING ERRCODE = '55000';
  END IF;
  UPDATE public.liveness_sessions SET status = p_status, completed_at = now()
   WHERE id = p_session AND status = 'pending';
END $$;
COMMENT ON FUNCTION record_liveness_result(uuid, uuid, verification_result_t) IS 'The face check result (pass, fail or review) of the member''s own pending session, with completed_at = now(), recorded once. 0007 actor guard. Migration 0088 (TRX-263).';
REVOKE ALL ON FUNCTION record_liveness_result(uuid, uuid, verification_result_t) FROM PUBLIC;

CREATE OR REPLACE FUNCTION request_liveness_manual_review(p_member uuid, p_session uuid)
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
  UPDATE public.liveness_sessions SET sent_to_manual_review = true
   WHERE id = p_session AND NOT sent_to_manual_review;
END $$;
COMMENT ON FUNCTION request_liveness_manual_review(uuid, uuid) IS 'Sends the member''s own face check session to manual review (sent_to_manual_review = true); a repeat changes nothing. 0007 actor guard. Migration 0088 (TRX-263).';
REVOKE ALL ON FUNCTION request_liveness_manual_review(uuid, uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION record_verification(
  p_member uuid, p_kind verification_kind_t, p_vendor text, p_vendor_ref text, p_attempt_no integer,
  p_result verification_result_t, p_score numeric, p_application uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_id uuid; v_attempt integer := coalesce(p_attempt_no, 1);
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
  IF p_kind IS NULL OR p_kind NOT IN ('phone', 'liveness', 'manual_review') THEN
    RAISE EXCEPTION 'verification kind not recorded by the member API' USING ERRCODE = '0A000';
  END IF;
  IF p_application IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.badge_applications b
                      WHERE b.id = p_application AND b.user_id = p_member) THEN
    RAISE EXCEPTION 'badge application not found' USING ERRCODE = '23503';
  END IF;
  -- A face check row names the member's own session and agrees with it.
  IF p_kind IN ('liveness', 'manual_review')
     AND NOT EXISTS (SELECT 1 FROM public.liveness_sessions s
                      WHERE s.user_id = p_member AND s.vendor = p_vendor
                        AND s.vendor_session_id = p_vendor_ref AND s.attempt_no = v_attempt
                        AND CASE p_kind
                              WHEN 'liveness' THEN s.status <> 'pending' AND s.status = p_result
                              ELSE s.sent_to_manual_review AND p_result = 'pending'
                            END) THEN
    RAISE EXCEPTION 'verification record does not match the face check session' USING ERRCODE = '23514';
  END IF;
  INSERT INTO public.verification_records (user_id, kind, vendor, vendor_ref, attempt_no, result, score,
                                           badge_application_id)
  VALUES (p_member, p_kind, p_vendor, p_vendor_ref, v_attempt, p_result, p_score, p_application)
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
COMMENT ON FUNCTION record_verification(uuid, verification_kind_t, text, text, integer, verification_result_t, numeric, uuid) IS 'One verification_records row of the member (kinds phone, liveness, manual_review), naming only the member''s own application; a liveness or manual_review row must match the member''s own session (result recorded, or sent to manual review). Returns the row id. 0007 actor guard. Migration 0088 (TRX-263).';
REVOKE ALL ON FUNCTION record_verification(uuid, verification_kind_t, text, text, integer, verification_result_t, numeric, uuid) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 3. The review deadline, computed at submit. 0077's body, then the computation.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION badge_applications_member_bounds() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE v_raw jsonb; v_hours integer := 24;
BEGIN
  IF app_current_user_id() IS NOT NULL AND NEW.status IS DISTINCT FROM OLD.status
     AND NOT (OLD.status IN ('draft', 'needs_fix') AND NEW.status = 'submitted') THEN
    RAISE EXCEPTION 'a member only submits a draft or a needs-fix application' USING ERRCODE = '42501';
  END IF;
  IF app_current_user_id() IS NOT NULL AND NEW.sla_due_at IS DISTINCT FROM OLD.sla_due_at
     AND NOT (OLD.status IN ('draft', 'needs_fix') AND NEW.status = 'submitted') THEN
    RAISE EXCEPTION 'the review deadline is set with the submit' USING ERRCODE = '42501';
  END IF;
  -- A resubmit clears the review reminder; a member never sets one (0077).
  IF app_current_user_id() IS NOT NULL AND NEW.reminder_sent_at IS DISTINCT FROM OLD.reminder_sent_at
     AND NOT (NEW.reminder_sent_at IS NULL AND OLD.status IN ('draft', 'needs_fix') AND NEW.status = 'submitted') THEN
    RAISE EXCEPTION 'the review reminder is cleared only with the submit' USING ERRCODE = '42501';
  END IF;
  -- 0088 (TRX-263): the deadline is the database's, from badge.sla_hours.
  IF OLD.status IN ('draft', 'needs_fix') AND NEW.status = 'submitted'
     AND (app_current_user_id() IS NOT NULL OR NEW.sla_due_at IS NOT DISTINCT FROM OLD.sla_due_at) THEN
    SELECT c.value INTO v_raw FROM remote_config c WHERE c.key = 'badge.sla_hours';
    IF jsonb_typeof(v_raw) = 'number' AND v_raw::numeric >= 1 AND v_raw::numeric <= 2147483647
       AND v_raw::numeric = trunc(v_raw::numeric) THEN
      v_hours := v_raw::numeric::integer;
    END IF;
    NEW.sla_due_at := now() + make_interval(hours => v_hours);
  END IF;
  RETURN NEW;
END $$;
COMMENT ON FUNCTION badge_applications_member_bounds() IS 'BEFORE UPDATE on badge_applications: with a member context, the status changes only from draft or needs_fix to submitted, and sla_due_at only with that submit, and reminder_sent_at only cleared with that submit (0077); on that submit sla_due_at = now() + badge.sla_hours hours (24 when the key has no whole value of at least 1), always with a member context and otherwise when the caller left it unchanged. Migrations 0077 (TRX-252) and 0088 (TRX-263).';
REVOKE EXECUTE ON FUNCTION badge_applications_member_bounds() FROM PUBLIC;
