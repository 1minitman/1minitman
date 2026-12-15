-- 0071 · MOD-08-DB-followup-access-hardening (P-0442; TRX-243): participant-scoped row policies
-- on the MOD-08 member tables, decisions read from the stored row, and member words kept out of
-- direct partition reads. Closes GAP-MOD08-14 to -17 as ruled by api-coordinator on 12 Dec 2026.
-- Phase: expand. Nothing is dropped but the policy `cp_own`, which is replaced by two narrower ones.
--
-- 1. GAP-MOD08-14 · conversation_participants: a member reads and updates only their own row
--    (`cp_member_read`, `cp_member_update`). There is no member INSERT or DELETE policy:
--    participant rows are written only by definer functions (decide_intro() and the like) and the
--    worker. Which columns a member may update is a column grant in roles/roles.sql.
-- 2. GAP-MOD08-15 · decide_intro(): once the caller's decision is stored, the function branches on
--    that stored decision, never on the argument of a repeat call (rule 5: decisions are final).
--    Otherwise the 0007 definition is kept as it was: the actor guard, SECURITY DEFINER, the
--    search_path, the cooldown from discovery.pass_memory_days and the EXECUTE grants.
-- 3. GAP-MOD08-16 · Row-level security on every MOD-08 member table, scoped to the participants:
--    conversations, intro_sessions, intro_messages, intro_decisions, dm_requests,
--    message_reactions, message_attachments, message_client_ids, message_failures, calls and
--    call_feedback. Members write as app_api only where a member route does: messages (sent, and
--    now the sender's own update for the soft delete), their own intro messages, their own
--    Direct Spec request, their own reactions, their own send idempotency key and failure row, and
--    their own call feedback. Everything else is written by definer functions and the worker.
--    As in the baseline (section 22), RLS is enabled without FORCE: the owner runs migrations, and
--    app_worker, app_admin_api and app_backup hold BYPASSRLS.
--    The four member views (v_chat_list, v_fresh_matches, v_likes_received, v_unread_counts) run
--    with the caller's rights (security_invoker), so the table policies above apply through them.
--    v_chat_list keeps its columns and joins the other member's profile with a LEFT JOIN, so a
--    thread stays listed with the name and photo null when that profile is not readable. The
--    likes view needs no new policy: reactions_own and dm_requests_member_read let the target read
--    the rows aimed at them.
--    is_blocked_pair() checks its caller as the 0007 matching functions do: with a member context
--    the member must be one of the pair; with none, only a login with BYPASSRLS or the owner may
--    call it. The profiles_read policy always passes the member as the first argument.
-- 4. GAP-MOD08-17 · messages partitions: a monthly partition of `messages` is reached through its
--    parent only, where the row policies and the column grants apply. restrict_partition_privileges()
--    takes the direct grants of app_api and app_admin_api off a partition; ensure_monthly_partitions()
--    calls it for every partition it creates from now on, and this file and roles/roles.sql apply it
--    to the partitions that exist. The admin API's column grants on the five member-text columns
--    themselves are in roles/roles.sql, after its table-wide grant, as TRX-199 did for face_templates.
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: the column grants of GAP-MOD08-17 and the
--     member column grants of items 1 and 3 live there and are taken back on every run.
--   * Every statement is safe to run a second time.

-- ---------------------------------------------------------------------------------------------
-- 4. Partition privileges (first, so ensure_monthly_partitions below can call it).
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION restrict_partition_privileges(p_parent text, p_partition text)
RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_role text;
BEGIN
  -- messages: reached through the parent only (row policies, admin column grants).
  IF p_parent = 'messages' THEN
    FOREACH v_role IN ARRAY ARRAY['app_api', 'app_admin_api'] LOOP
      IF to_regrole(v_role) IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', p_partition, v_role);
      END IF;
    END LOOP;
  END IF;
END $$;
COMMENT ON FUNCTION restrict_partition_privileges(text, text) IS 'Takes the direct grants of app_api and app_admin_api off a partition of messages, so its rows are read only through the parent (row policies, column grants). Called by ensure_monthly_partitions for each partition it creates and by roles.sql for every existing one. Migration 0071 (TRX-243).';
REVOKE EXECUTE ON FUNCTION restrict_partition_privileges(text, text) FROM PUBLIC;

-- The 0036 definition with one added line: restrict_partition_privileges() after CREATE TABLE.
CREATE OR REPLACE FUNCTION ensure_monthly_partitions(p_parent text, p_from date, p_months int)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_start date := date_trunc('month', p_from)::date;
  v_lo date; v_hi date; v_name text; v_made int := 0;
  v_tries constant int := 5;
  v_wait_ms constant int := least(500, extract(epoch FROM current_setting('deadlock_timeout')::interval) * 500);
  v_deadline timestamptz;
  v_caller text := current_setting('lock_timeout');
BEGIN
  FOR i IN 0 .. p_months - 1 LOOP
    v_lo := (v_start + make_interval(months => i))::date;
    v_hi := (v_start + make_interval(months => i + 1))::date;
    v_name := p_parent || '_p' || to_char(v_lo, 'YYYYMM');
    CONTINUE WHEN to_regclass(v_name) IS NOT NULL;
    FOR v_try IN 1 .. v_tries LOOP
      BEGIN
        v_deadline := clock_timestamp() + make_interval(secs => v_wait_ms / 1000.0);
        PERFORM lock_partitioned_table_for_ddl(p_parent::regclass, false, v_deadline);
        IF to_regclass(v_name) IS NULL THEN  -- another run may have made it meanwhile
          PERFORM lock_timeout_until(v_deadline);  -- the DDL's own locks share the deadline
          EXECUTE format('CREATE TABLE %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L)',
                         v_name, p_parent, v_lo::timestamptz, v_hi::timestamptz);
          PERFORM restrict_partition_privileges(p_parent, v_name);  -- 0071 (TRX-243)
          v_made := v_made + 1;
        END IF;
        PERFORM set_config('lock_timeout', v_caller, true);
        EXIT;
      EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
        IF v_try = v_tries THEN
          RAISE EXCEPTION 'ensure_monthly_partitions: % stayed locked through % tries of %ms', v_name, v_tries, v_wait_ms
            USING ERRCODE = '55P03', HINT = 'Writers held the tables; the job retries later.';
        END IF;
        PERFORM pg_sleep(0.05 * v_try + random() * 0.1);
      END;
    END LOOP;
  END LOOP;
  RETURN v_made;
END $$;
COMMENT ON FUNCTION ensure_monthly_partitions(text, date, int) IS 'Creates missing monthly partitions <parent>_pYYYYMM. Job: partitions.ensure (monthly). Takes its locks through lock_partitioned_table_for_ddl, all of one try by one deadline of half the deadlock_timeout (500 ms at most), up to 5 tries, then raises 55P03 (migration 0036, TRX-179). Each new partition gets restrict_partition_privileges (migration 0071, TRX-243). Old partitions are detached and archived by retention jobs.';
REVOKE EXECUTE ON FUNCTION ensure_monthly_partitions(text, date, int) FROM PUBLIC;

DO $$
DECLARE
  p record;
BEGIN
  FOR p IN SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
            WHERE i.inhparent = 'public.messages'::regclass
  LOOP
    PERFORM restrict_partition_privileges('messages', p.relname);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------------------------
-- 1. conversation_participants: the member's own row, read and update only.
-- ---------------------------------------------------------------------------------------------
DROP POLICY IF EXISTS cp_own ON conversation_participants;
DROP POLICY IF EXISTS cp_member_read ON conversation_participants;
DROP POLICY IF EXISTS cp_member_update ON conversation_participants;
CREATE POLICY cp_member_read ON conversation_participants FOR SELECT
  USING (user_id = app_current_user_id());
CREATE POLICY cp_member_update ON conversation_participants FOR UPDATE
  USING (user_id = app_current_user_id()) WITH CHECK (user_id = app_current_user_id());

-- ---------------------------------------------------------------------------------------------
-- 2. decide_intro(): the 0007 body; the waiting branch reads the caller's stored decision.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION decide_intro(p_session uuid, p_user uuid, p_decision intro_decision_t)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE s intro_sessions%ROWTYPE; v_keep int; v_n int; v_cid uuid; v_mine intro_decision_t;
BEGIN
  -- 0007 actor guard (see the header of 0007).
  IF app_current_user_id() IS NOT NULL THEN
    IF p_user IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO s FROM intro_sessions WHERE id = p_session FOR UPDATE;
  IF NOT FOUND OR p_user NOT IN (s.user_a, s.user_b) THEN
    RAISE EXCEPTION 'not a participant' USING ERRCODE = '42501';
  END IF;
  IF s.status IN ('decided','expired') THEN RETURN s.outcome; END IF;
  INSERT INTO intro_decisions (intro_session_id, user_id, decision) VALUES (p_session, p_user, p_decision)
  ON CONFLICT DO NOTHING;
  -- 0071 (TRX-243, rule 5): the decision that counts is the one stored first, whatever this
  -- call passed.
  SELECT decision INTO v_mine FROM intro_decisions WHERE intro_session_id = p_session AND user_id = p_user;
  SELECT count(*), count(*) FILTER (WHERE decision = 'keep') INTO v_n, v_keep
    FROM intro_decisions WHERE intro_session_id = p_session;
  IF v_n < 2 AND v_mine = 'keep' THEN RETURN 'waiting'; END IF;

  IF v_keep = 2 THEN
    INSERT INTO conversations (kind, user_a, user_b, match_id, intro_session_id, state, opened_via)
    VALUES ('match', s.user_a, s.user_b, s.match_id, s.id, 'open', 'both_keep')
    RETURNING id INTO v_cid;
    INSERT INTO conversation_participants (conversation_id, user_id) VALUES (v_cid, s.user_a), (v_cid, s.user_b);
    UPDATE intro_messages SET kept = true WHERE intro_session_id = p_session;
    UPDATE intro_sessions SET status = 'decided', outcome = 'both_keep', decided_at = now() WHERE id = p_session;
    RETURN 'both_keep';
  END IF;

  UPDATE intro_sessions SET status = 'decided', outcome = 'moved_on', decided_at = now() WHERE id = p_session;
  UPDATE matches SET status = 'moved_on', ended_at = now(), ended_reason = 'moved_on', ended_by = p_user WHERE id = s.match_id;
  INSERT INTO pair_cooldowns (user_id, other_id, reason, until) VALUES
    (s.user_a, s.user_b, 'moved_on', now() + make_interval(days => config_int('discovery.pass_memory_days', 30))),
    (s.user_b, s.user_a, 'moved_on', now() + make_interval(days => config_int('discovery.pass_memory_days', 30)))
  ON CONFLICT (user_id, other_id, reason) DO UPDATE SET until = EXCLUDED.until;
  RETURN 'moved_on';
END $$;
REVOKE EXECUTE ON FUNCTION decide_intro(uuid, uuid, intro_decision_t) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 3. Participant-scoped policies on the MOD-08 member tables.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE conversations       ENABLE ROW LEVEL SECURITY;
ALTER TABLE intro_sessions      ENABLE ROW LEVEL SECURITY;
ALTER TABLE intro_messages      ENABLE ROW LEVEL SECURITY;
ALTER TABLE intro_decisions     ENABLE ROW LEVEL SECURITY;
ALTER TABLE dm_requests         ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_reactions   ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_client_ids  ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_failures    ENABLE ROW LEVEL SECURITY;
ALTER TABLE calls               ENABLE ROW LEVEL SECURITY;
ALTER TABLE call_feedback       ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS conversations_member_read ON conversations;
CREATE POLICY conversations_member_read ON conversations FOR SELECT
  USING (app_current_user_id() IN (user_a, user_b));

DROP POLICY IF EXISTS intro_sessions_member_read ON intro_sessions;
CREATE POLICY intro_sessions_member_read ON intro_sessions FOR SELECT
  USING (app_current_user_id() IN (user_a, user_b));

DROP POLICY IF EXISTS intro_messages_member_read ON intro_messages;
DROP POLICY IF EXISTS intro_messages_send ON intro_messages;
CREATE POLICY intro_messages_member_read ON intro_messages FOR SELECT
  USING (EXISTS (SELECT 1 FROM intro_sessions s
                 WHERE s.id = intro_messages.intro_session_id AND app_current_user_id() IN (s.user_a, s.user_b)));
CREATE POLICY intro_messages_send ON intro_messages FOR INSERT
  WITH CHECK (sender_id = app_current_user_id()
              AND EXISTS (SELECT 1 FROM intro_sessions s
                          WHERE s.id = intro_messages.intro_session_id AND app_current_user_id() IN (s.user_a, s.user_b)));

-- Decisions are blind until the session settles: a member reads only their own.
DROP POLICY IF EXISTS intro_decisions_own_read ON intro_decisions;
CREATE POLICY intro_decisions_own_read ON intro_decisions FOR SELECT
  USING (user_id = app_current_user_id());

DROP POLICY IF EXISTS dm_requests_member_read ON dm_requests;
DROP POLICY IF EXISTS dm_requests_send ON dm_requests;
CREATE POLICY dm_requests_member_read ON dm_requests FOR SELECT
  USING (app_current_user_id() IN (sender_id, recipient_id));
CREATE POLICY dm_requests_send ON dm_requests FOR INSERT
  WITH CHECK (sender_id = app_current_user_id()
              AND EXISTS (SELECT 1 FROM conversations c
                          WHERE c.id = dm_requests.conversation_id
                            AND app_current_user_id() IN (c.user_a, c.user_b)
                            AND dm_requests.recipient_id IN (c.user_a, c.user_b)
                            AND dm_requests.recipient_id <> app_current_user_id()));

-- Reactions and attachments are read by the participants of the thread, as messages_read does.
DROP POLICY IF EXISTS message_reactions_member_read ON message_reactions;
DROP POLICY IF EXISTS message_reactions_add ON message_reactions;
DROP POLICY IF EXISTS message_reactions_remove ON message_reactions;
CREATE POLICY message_reactions_member_read ON message_reactions FOR SELECT
  USING (EXISTS (SELECT 1 FROM conversation_participants cp
                 WHERE cp.conversation_id = message_reactions.conversation_id
                   AND cp.user_id = app_current_user_id() AND cp.hidden_at IS NULL));
CREATE POLICY message_reactions_add ON message_reactions FOR INSERT
  WITH CHECK (user_id = app_current_user_id()
              AND EXISTS (SELECT 1 FROM conversation_participants cp
                          WHERE cp.conversation_id = message_reactions.conversation_id
                            AND cp.user_id = app_current_user_id()));
CREATE POLICY message_reactions_remove ON message_reactions FOR DELETE
  USING (user_id = app_current_user_id());

DROP POLICY IF EXISTS message_attachments_member_read ON message_attachments;
CREATE POLICY message_attachments_member_read ON message_attachments FOR SELECT
  USING (EXISTS (SELECT 1 FROM conversation_participants cp
                 WHERE cp.conversation_id = message_attachments.conversation_id
                   AND cp.user_id = app_current_user_id() AND cp.hidden_at IS NULL));

-- The send path's own rows: the idempotency key and the failure record are the sender's, written
-- only for a conversation the sender holds a participant row in, as messages_send requires.
DROP POLICY IF EXISTS message_client_ids_own_read ON message_client_ids;
DROP POLICY IF EXISTS message_client_ids_add ON message_client_ids;
CREATE POLICY message_client_ids_own_read ON message_client_ids FOR SELECT
  USING (sender_id = app_current_user_id());
CREATE POLICY message_client_ids_add ON message_client_ids FOR INSERT
  WITH CHECK (sender_id = app_current_user_id()
              AND EXISTS (SELECT 1 FROM conversation_participants cp
                          WHERE cp.conversation_id = message_client_ids.conversation_id
                            AND cp.user_id = app_current_user_id()));

DROP POLICY IF EXISTS message_failures_own_read ON message_failures;
DROP POLICY IF EXISTS message_failures_add ON message_failures;
CREATE POLICY message_failures_own_read ON message_failures FOR SELECT
  USING (sender_id = app_current_user_id());
-- conversation_id is null for a send that failed before a conversation existed.
CREATE POLICY message_failures_add ON message_failures FOR INSERT
  WITH CHECK (sender_id = app_current_user_id()
              AND (conversation_id IS NULL
                   OR EXISTS (SELECT 1 FROM conversation_participants cp
                              WHERE cp.conversation_id = message_failures.conversation_id
                                AND cp.user_id = app_current_user_id())));

DROP POLICY IF EXISTS calls_member_read ON calls;
CREATE POLICY calls_member_read ON calls FOR SELECT
  USING (app_current_user_id() IN (caller_id, callee_id));

DROP POLICY IF EXISTS call_feedback_own_read ON call_feedback;
DROP POLICY IF EXISTS call_feedback_add ON call_feedback;
CREATE POLICY call_feedback_own_read ON call_feedback FOR SELECT
  USING (user_id = app_current_user_id());
-- Feedback on a call the member was on, in a conversation they hold a participant row in.
CREATE POLICY call_feedback_add ON call_feedback FOR INSERT
  WITH CHECK (user_id = app_current_user_id()
              AND EXISTS (SELECT 1 FROM calls k
                          JOIN conversation_participants cp
                            ON cp.conversation_id = k.conversation_id AND cp.user_id = app_current_user_id()
                          WHERE k.id = call_feedback.call_id AND app_current_user_id() IN (k.caller_id, k.callee_id)));

-- messages: the sender's own update (the soft delete, deleted_at), in a thread they are in. The
-- columns a member may change are a column grant in roles/roles.sql.
DROP POLICY IF EXISTS messages_sender_update ON messages;
CREATE POLICY messages_sender_update ON messages FOR UPDATE
  USING (sender_id = app_current_user_id()
         AND EXISTS (SELECT 1 FROM conversation_participants cp
                     WHERE cp.conversation_id = messages.conversation_id AND cp.user_id = app_current_user_id()))
  WITH CHECK (sender_id = app_current_user_id());

-- The member views apply the caller's policies. v_chat_list keeps its columns; the other member's
-- profile is a LEFT JOIN, so a thread stays listed when that profile is not readable under
-- profiles_read (hidden, or a block), with other_nickname and other_main_photo_id null. The photo
-- joins on the readable profile row, so it is null whenever the name is.
CREATE OR REPLACE VIEW v_chat_list WITH (security_invoker = true) AS
SELECT cp.user_id, c.id AS conversation_id, c.kind, c.state,
       CASE WHEN c.user_a = cp.user_id THEN c.user_b ELSE c.user_a END AS other_user_id,
       p.nickname AS other_nickname, pm.media_id AS other_main_photo_id,
       c.last_message_at, c.last_message_preview, cp.unread_count, cp.holds_slot, cp.muted_until, cp.read_only_reason
FROM conversation_participants cp
JOIN conversations c ON c.id = cp.conversation_id AND c.state <> 'closed'
LEFT JOIN profiles p ON p.user_id = CASE WHEN c.user_a = cp.user_id THEN c.user_b ELSE c.user_a END
LEFT JOIN profile_media pm ON pm.user_id = p.user_id AND pm.is_main
WHERE cp.hidden_at IS NULL AND cp.archived_at IS NULL;
ALTER VIEW v_chat_list SET (security_invoker = true);
ALTER VIEW v_fresh_matches SET (security_invoker = true);
ALTER VIEW v_likes_received SET (security_invoker = true);
ALTER VIEW v_unread_counts SET (security_invoker = true);

-- is_blocked_pair(): the caller is checked as in the 0007 matching functions. Same signature,
-- result, definer clause and search_path; EXECUTE stays as roles.sql grants it.
CREATE OR REPLACE FUNCTION is_blocked_pair(p_a uuid, p_b uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF app_current_user_id() IS DISTINCT FROM p_a AND app_current_user_id() IS DISTINCT FROM p_b THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  RETURN EXISTS (SELECT 1 FROM blocks b WHERE b.unblocked_at IS NULL
                 AND ((b.blocker_id = p_a AND b.blocked_id = p_b) OR (b.blocker_id = p_b AND b.blocked_id = p_a)));
END $$;
REVOKE EXECUTE ON FUNCTION is_blocked_pair(uuid, uuid) FROM PUBLIC;
