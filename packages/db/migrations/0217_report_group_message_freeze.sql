-- 0217 · MOD-09-API-followup-report-subjects (P-0738; TRX-516; GAP-MOD09-35), as ruled by
-- api-coordinator on 21 Dec 2026. Phase: expand; a function and one index, no table change.
--
-- MOD-09 rule 3 for a group message: a report of a message in a group, with `include_messages`,
-- freezes the reported message and the newest `reports.evidence_message_count` (50) messages of the
-- group up to it as a `group_message_snapshot` (`report_evidence`; the kind is in 0001's CHECK, with
-- no writer until now), in the report's transaction.
--
-- freeze_report_group_messages(report, actor):
--   * the 0007 actor guard, then the report locked and checked: the actor's own, about a group
--     message, messages asked for, nothing frozen yet;
--   * only what the reporter could see as a member at that time: their membership is active, and
--     messages from their `joined_at` onward (never history from before they joined), up to and
--     including the reported message, without senders blocked either way (as the room lists them,
--     0158's list_group_messages);
--   * each message as `from` (reporter, reported, or other_member: never named), `kind`, `body`
--     (null once deleted for everyone) and `created_at`; no message, member or group id in it
--     (coordinator: pseudonymised, no ids). The evidence viewer reads this shape as it reads a
--     chat's (`snapshotMessages`, sender `other` for any other member);
--   * answers the number of messages frozen.
-- SECURITY DEFINER (the member login reads the room through RLS, but the snapshot must be written
-- whole and as the report's own evidence), search_path pinned, EXECUTE revoked from PUBLIC and
-- granted to the member API only, guarded as CI migrates before the roles exist.
--
-- idx_reports_group_subject: the reports of one group (A18's report count and "has reports"
-- filter, and the review case a group's reports share; coordinator Q5 (c)), a partial index so
-- the other subjects pay nothing.
--
-- Safe to run a second time.

CREATE OR REPLACE FUNCTION freeze_report_group_messages(p_report uuid, p_actor uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_report public.reports%ROWTYPE;
  v_group uuid;
  v_at timestamptz;
  v_joined timestamptz;
  v_limit integer;
  v_snapshot jsonb;
  v_count integer;
BEGIN
  -- 0007 actor guard.
  IF app_current_user_id() IS NOT NULL THEN
    IF p_actor IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_report FROM public.reports WHERE id = p_report FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_report.reporter_id IS DISTINCT FROM p_actor THEN
    RAISE EXCEPTION 'not the reporter' USING ERRCODE = '42501';
  END IF;
  IF v_report.subject_type <> 'group_message' OR NOT v_report.include_messages THEN
    RAISE EXCEPTION 'nothing to freeze' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM public.report_evidence e
              WHERE e.report_id = p_report AND e.kind = 'group_message_snapshot') THEN
    RAISE EXCEPTION 'already frozen' USING ERRCODE = '55000';
  END IF;

  SELECT m.group_id, m.created_at INTO v_group, v_at
    FROM public.group_messages m WHERE m.id = v_report.subject_id
   LIMIT 1;
  IF v_group IS NULL THEN
    RAISE EXCEPTION 'no message' USING ERRCODE = 'P0002';
  END IF;
  -- The reporter's own window on the room: an active membership, from its join.
  SELECT gm.joined_at INTO v_joined FROM public.group_members gm
   WHERE gm.group_id = v_group AND gm.user_id = p_actor AND gm.status = 'active';
  IF v_joined IS NULL OR v_at < v_joined THEN
    RAISE EXCEPTION 'not a member then' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE((value #>> '{}')::integer, 50) INTO v_limit
    FROM public.remote_config WHERE key = 'reports.evidence_message_count';
  v_limit := COALESCE(v_limit, 50);

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'from', CASE WHEN x.sender_id = v_report.reporter_id THEN 'reporter'
                        WHEN x.sender_id = v_report.reported_user_id THEN 'reported'
                        ELSE 'other_member' END,
           'kind', x.kind,
           'body', CASE WHEN x.deleted_at IS NULL THEN x.body END,
           'created_at', x.created_at) ORDER BY x.created_at, x.id), '[]'::jsonb),
         count(*)
    INTO v_snapshot, v_count
    FROM (SELECT m.id, m.sender_id, m.kind, m.body, m.deleted_at, m.created_at
            FROM public.group_messages m
           WHERE m.group_id = v_group
             AND m.created_at >= v_joined
             AND (m.created_at, m.id) <= (v_at, v_report.subject_id)
             AND (m.sender_id IS NULL OR NOT is_blocked_pair(p_actor, m.sender_id)
                  OR m.sender_id = v_report.reported_user_id)
           ORDER BY m.created_at DESC, m.id DESC
           LIMIT v_limit) x;

  INSERT INTO public.report_evidence (id, report_id, kind, snapshot)
  VALUES (uuid_v7(), p_report, 'group_message_snapshot', v_snapshot);
  RETURN v_count;
END;
$$;
REVOKE ALL ON FUNCTION freeze_report_group_messages(uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION freeze_report_group_messages(uuid, uuid) IS
  'P-0738 (TRX-516, GAP-MOD09-35): a group-message report''s evidence, frozen as the reporter saw the room from their join: the reported message and the newest reports.evidence_message_count up to it, senders as reporter, reported or other_member, no ids.';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    GRANT EXECUTE ON FUNCTION freeze_report_group_messages(uuid, uuid) TO app_api;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_reports_group_subject ON reports (subject_id)
  WHERE subject_type = 'group';
COMMENT ON INDEX idx_reports_group_subject IS
  'P-0738: the reports of one group (A18 report_count and has_reports; the shared group_review case).';
