-- 0100 · MOD-09-API-04 (P-0486; TRX-278; GAP-MOD09-36, GAP-MOD09-38; coordinator 14 Dec 2026):
-- the chat evidence of a report, and the money-report rule.
--
-- 1. freeze_report_messages(report, actor) (MOD-09 rule 3; [UF §15.11]): in the report's own
--    transaction, one `report_evidence` row of kind `message_snapshot` with the newest
--    `reports.evidence_message_count` (50, 0097) messages between the reporter and the reported
--    member, oldest first. Each element holds only `id`, `from` (`reporter` or `reported`), `kind`,
--    `body` (null for a deleted message) and `created_at`. A report about a message or a DM
--    request freezes that conversation; any other report, every conversation of the pair.
--    It is a definer because the member's own read of `messages` stops at a conversation they have
--    hidden, and a block hides it: a member who blocked someone can still report them (TRX-278) and
--    their evidence must be frozen. The 0007 actor guard applies; a member freezes only their own
--    report, once, and only when it asked for messages, and reads only conversations the reporter
--    takes part in. Messages the reporter hid or deleted for themselves are still evidence; a
--    message deleted for everyone keeps its place with no body. Returns the number frozen.
--    This is what ends the hold of 0093 (`message_purge_held`) on a report that asked for messages.
-- 2. report_message_sender(message, actor): who sent a message the actor reports, when it is in a
--    conversation the actor takes part in, else null. A definer for the same reason as 1: a member
--    who hid the conversation (a block hides it) can still report what was said in it. The 0007
--    actor guard applies; the API answers 404 for null.
-- 3. The money-report rule (MOD-09 rule 8; GAP-MOD09-08's resolution; GAP-MOD09-38): a `velocity`
--    rule `money.reports` on `report` with `auto_restrict`, evaluated once per distinct reporter of
--    a money report about a member. Seeded inactive with a PLACEHOLDER threshold: the count and
--    window are the T&S lead's (DECISION), and the restriction command is a placeholder (GAP-MOD09-30).
--
-- Run notes
--   * Run `pnpm db:roles` afterwards: EXECUTE on freeze_report_messages() is granted there.
--   * Safe to run a second time.

CREATE OR REPLACE FUNCTION freeze_report_messages(p_report uuid, p_actor uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_member boolean;
  v_report public.reports%ROWTYPE;
  v_limit integer;
  v_conversations uuid[];
  v_snapshot jsonb;
  v_count integer;
BEGIN
  -- 0007 actor guard.
  v_member := app_current_user_id() IS NOT NULL;
  IF v_member THEN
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
  IF NOT v_report.include_messages OR v_report.reported_user_id IS NULL THEN
    RAISE EXCEPTION 'no messages asked' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM public.report_evidence e
              WHERE e.report_id = p_report AND e.kind = 'message_snapshot') THEN
    RAISE EXCEPTION 'already frozen' USING ERRCODE = '55000';
  END IF;

  -- The pair's conversations; a message or DM request narrows them to its own.
  SELECT array_agg(c.id) INTO v_conversations
    FROM public.conversations c
   WHERE ((c.user_a = v_report.reporter_id AND c.user_b = v_report.reported_user_id)
          OR (c.user_a = v_report.reported_user_id AND c.user_b = v_report.reporter_id))
     -- The reporter takes part in every conversation read (coordinator, 14 Dec 2026).
     AND EXISTS (SELECT 1 FROM public.conversation_participants p
                  WHERE p.conversation_id = c.id AND p.user_id = v_report.reporter_id)
     AND (v_report.subject_type NOT IN ('message', 'dm_request')
          OR (v_report.subject_type = 'dm_request'
              AND c.id = (SELECT d.conversation_id FROM public.dm_requests d WHERE d.id = v_report.subject_id))
          OR (v_report.subject_type = 'message'
              AND EXISTS (SELECT 1 FROM public.messages m
                           WHERE m.conversation_id = c.id AND m.id = v_report.subject_id)));
  IF v_conversations IS NULL THEN
    RAISE EXCEPTION 'no conversation' USING ERRCODE = 'P0002';
  END IF;

  SELECT COALESCE((value #>> '{}')::integer, 50) INTO v_limit
    FROM public.remote_config WHERE key = 'reports.evidence_message_count';
  v_limit := COALESCE(v_limit, 50);

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'id', x.id,
           'from', CASE WHEN x.sender_id = v_report.reporter_id THEN 'reporter'
                        WHEN x.sender_id = v_report.reported_user_id THEN 'reported' END,
           'kind', x.kind,
           'body', CASE WHEN x.deleted_at IS NULL THEN x.body END,
           'created_at', x.created_at) ORDER BY x.created_at, x.id), '[]'::jsonb),
         count(*)
    INTO v_snapshot, v_count
    FROM (SELECT m.id, m.sender_id, m.kind, m.body, m.deleted_at, m.created_at
            FROM public.messages m
           WHERE m.conversation_id = ANY (v_conversations)
           ORDER BY m.created_at DESC, m.id DESC
           LIMIT v_limit) x;

  INSERT INTO public.report_evidence (id, report_id, kind, conversation_id, snapshot)
  VALUES (uuid_v7(), p_report, 'message_snapshot',
          CASE WHEN cardinality(v_conversations) = 1 THEN v_conversations[1] END, v_snapshot);
  RETURN v_count;
END;
$$;
REVOKE ALL ON FUNCTION freeze_report_messages(uuid, uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION report_message_sender(p_message uuid, p_actor uuid) RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_sender uuid;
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
  SELECT m.sender_id INTO v_sender
    FROM public.messages m
   WHERE m.id = p_message
     AND m.conversation_id IN (SELECT p.conversation_id FROM public.conversation_participants p
                                WHERE p.user_id = p_actor)
   LIMIT 1;
  RETURN v_sender;
END;
$$;
REVOKE ALL ON FUNCTION report_message_sender(uuid, uuid) FROM PUBLIC;

INSERT INTO abuse_rules (key, name, kind, pattern, applies_to, action, threshold, is_active) VALUES
  ('money.reports', 'Money-related reports from several members', 'velocity', NULL, '{report}',
   'auto_restrict', '{"window_seconds": 2592000, "count": 3}', false)
ON CONFLICT (key) DO NOTHING;
