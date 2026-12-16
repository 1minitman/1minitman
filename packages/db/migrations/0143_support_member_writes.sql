-- 0143 · MOD-14-API-02 (P-0544; TRX-329; MOD-14 plan §4.1, §4.3 rules 4–8; STD-15 client ids;
-- api-coordinator 15 Dec 2026, Q1–Q3). Phase: expand.
--
-- The member's support writes, as guarded definers on the 0139 pattern (no member write policy on
-- tickets or messages). Each answers for the calling member only (app.user_id; none set, refused
-- with 42501), runs as its owner with the search path pinned, and only app_api may execute it
-- (roles.sql).
--
-- 1. `support_client_ids`: the client id of each member write (STD-15; §4.1 Idempotency), as
--    `message_client_ids` does for chat: written first in the write's transaction; a retry with the
--    same id answers the original, with another kind of write 409 (SQLSTATE SPCID). Row security
--    on with no policy, and no member API grant: only the definers touch it. 7 days (registered
--    with MOD-16's retention register). PII: none.
-- 2. open_support_ticket(client id, body, topic, help article, quick topic): the member's open
--    in-app chat ticket (any status but solved or closed, not merged) takes the message, else a new
--    ticket opens with `reply_due_at = now() + support.first_response_hours` (rule 4). The message
--    moves the ticket to `pending_agent` (rule 8).
-- 3. post_support_message(client id, ticket, body, quick topic): the member's own ticket only
--    (else P0002, the API's 404). A closed or merged ticket refuses with SPCLS (409
--    `ticket_closed`); a solved one reopens to `pending_agent` (coordinator, Q3; TRX-329).
-- 4. mark_support_read(ticket): stamps `read_by_member_at` on the ticket's agent and system
--    messages not yet read, never an internal note (GAP-MOD14-02, TRX-037).
-- 5. support_ticket_messages(ticket, before, before id, limit): the member's own ticket's messages,
--    newest first, never an internal note (rule 5), with the agent's support-facing
--    `display_name` only (rule 7; app_api reads no admin_users column, P-0459).
-- 6. send_feedback(client id, rating, text, screen, platform, app version): the member's feedback,
--    once per client id.
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: the EXECUTE grants and the REVOKE are there.
--   * Every statement is safe to run a second time.

-- 1 ------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS support_client_ids (
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id  uuid NOT NULL,
  kind       text NOT NULL CHECK (kind IN ('ticket', 'message', 'feedback')),
  target_id  uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, client_id)
);
CREATE INDEX IF NOT EXISTS idx_support_client_ids_brin ON support_client_ids USING brin (created_at);
COMMENT ON TABLE support_client_ids IS 'MOD-14 (P-0544, TRX-329): idempotency for a member''s ticket, reply and feedback writes (STD-15 client ids). Written first by the support definers in the write''s transaction; a repeat returns the original; another kind answers 409. Retention 7 days (MOD-16 register). PII: none.';
ALTER TABLE support_client_ids ENABLE ROW LEVEL SECURITY;

/** The 0007 actor guard for the member-only support definers: a member must be set. */
CREATE OR REPLACE FUNCTION support_member() RETURNS uuid
LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
DECLARE v_member uuid := app_current_user_id();
BEGIN
  IF v_member IS NULL THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  RETURN v_member;
END $$;
REVOKE ALL ON FUNCTION support_member() FROM PUBLIC;

/**
 * Claims a client id for a write of `p_kind`: NULL when new (the caller then writes and records the
 * target), else the original target. Another kind under the same id raises SPCID.
 */
CREATE OR REPLACE FUNCTION support_claim_client_id(p_member uuid, p_client uuid, p_kind text)
RETURNS uuid
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE v_kind text; v_target uuid;
BEGIN
  INSERT INTO support_client_ids (user_id, client_id, kind) VALUES (p_member, p_client, p_kind)
  ON CONFLICT (user_id, client_id) DO NOTHING;
  IF FOUND THEN RETURN NULL; END IF;
  SELECT kind, target_id INTO v_kind, v_target FROM support_client_ids
   WHERE user_id = p_member AND client_id = p_client;
  IF v_kind <> p_kind OR v_target IS NULL THEN
    RAISE EXCEPTION 'client id already used for another write' USING ERRCODE = 'SPCID';
  END IF;
  RETURN v_target;
END $$;
REVOKE ALL ON FUNCTION support_claim_client_id(uuid, uuid, text) FROM PUBLIC;

-- 2 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION open_support_ticket(p_client uuid, p_body text, p_topic text,
                                               p_help_article uuid, p_quick_topic text)
RETURNS TABLE (ticket_id uuid, message_id uuid, reused boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_member uuid := support_member();
  v_done uuid;
  v_ticket uuid;
  v_message uuid;
  v_reused boolean := true;
  v_hours int;
BEGIN
  v_done := support_claim_client_id(v_member, p_client, 'ticket');
  IF v_done IS NOT NULL THEN
    RETURN QUERY SELECT m.ticket_id, m.id, NULL::boolean FROM support_messages m WHERE m.id = v_done;
    RETURN;
  END IF;
  SELECT t.id INTO v_ticket FROM support_tickets t
   WHERE t.user_id = v_member AND t.channel = 'in_app_chat'
     AND t.status NOT IN ('solved', 'closed') AND t.merged_into_id IS NULL
   ORDER BY t.created_at DESC, t.id DESC LIMIT 1
   FOR UPDATE;
  IF v_ticket IS NULL THEN
    v_reused := false;
    SELECT (rc.value #>> '{}')::int INTO v_hours FROM remote_config rc
     WHERE rc.key = 'support.first_response_hours';
    INSERT INTO support_tickets (user_id, channel, topic_key, help_article_id, status, reply_due_at)
    VALUES (v_member, 'in_app_chat', p_topic, p_help_article, 'pending_agent',
            CASE WHEN v_hours IS NULL THEN NULL ELSE now() + make_interval(hours => v_hours) END)
    RETURNING id INTO v_ticket;
  ELSE
    UPDATE support_tickets SET status = 'pending_agent', updated_at = now() WHERE id = v_ticket;
  END IF;
  INSERT INTO support_messages (ticket_id, author_kind, author_user_id, body, quick_topic)
  VALUES (v_ticket, 'member', v_member, p_body, p_quick_topic)
  RETURNING id INTO v_message;
  UPDATE support_client_ids SET target_id = v_message
   WHERE user_id = v_member AND client_id = p_client;
  RETURN QUERY SELECT v_ticket, v_message, v_reused;
END $$;
REVOKE ALL ON FUNCTION open_support_ticket(uuid, text, text, uuid, text) FROM PUBLIC;

-- 3 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION post_support_message(p_client uuid, p_ticket uuid, p_body text,
                                                p_quick_topic text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_member uuid := support_member();
  v_done uuid;
  v_status text;
  v_merged uuid;
  v_message uuid;
BEGIN
  SELECT t.status::text, t.merged_into_id INTO v_status, v_merged FROM support_tickets t
   WHERE t.id = p_ticket AND t.user_id = v_member
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such ticket' USING ERRCODE = 'P0002';
  END IF;
  v_done := support_claim_client_id(v_member, p_client, 'message');
  IF v_done IS NOT NULL THEN
    RETURN v_done;
  END IF;
  IF v_status = 'closed' OR v_merged IS NOT NULL THEN
    RAISE EXCEPTION 'ticket closed' USING ERRCODE = 'SPCLS';
  END IF;
  INSERT INTO support_messages (ticket_id, author_kind, author_user_id, body, quick_topic)
  VALUES (p_ticket, 'member', v_member, p_body, p_quick_topic)
  RETURNING id INTO v_message;
  -- Rule 8; a solved ticket reopens (TRX-329).
  UPDATE support_tickets SET status = 'pending_agent', updated_at = now() WHERE id = p_ticket;
  UPDATE support_client_ids SET target_id = v_message
   WHERE user_id = v_member AND client_id = p_client;
  RETURN v_message;
END $$;
REVOKE ALL ON FUNCTION post_support_message(uuid, uuid, text, text) FROM PUBLIC;

-- 4 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION mark_support_read(p_ticket uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_member uuid := support_member(); v_count integer;
BEGIN
  PERFORM 1 FROM support_tickets t WHERE t.id = p_ticket AND t.user_id = v_member;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such ticket' USING ERRCODE = 'P0002';
  END IF;
  UPDATE support_messages SET read_by_member_at = now()
   WHERE ticket_id = p_ticket AND author_kind <> 'member' AND NOT is_internal_note
     AND read_by_member_at IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION mark_support_read(uuid) FROM PUBLIC;

-- 5 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION support_ticket_messages(p_ticket uuid, p_before timestamptz,
                                                   p_before_id uuid, p_limit integer)
RETURNS TABLE (id uuid, author_kind text, agent_display_name text, body text, quick_topic text,
               created_at timestamptz, read_by_member_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_member uuid := support_member();
BEGIN
  PERFORM 1 FROM support_tickets t WHERE t.id = p_ticket AND t.user_id = v_member;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such ticket' USING ERRCODE = 'P0002';
  END IF;
  RETURN QUERY
    SELECT m.id, m.author_kind::text,
           CASE WHEN m.author_kind = 'agent' THEN a.display_name END,
           m.body, m.quick_topic, m.created_at, m.read_by_member_at
      FROM support_messages m
      LEFT JOIN admin_users a ON a.id = m.author_admin_id
     WHERE m.ticket_id = p_ticket AND NOT m.is_internal_note
       AND (p_before IS NULL OR (m.created_at, m.id) < (p_before, p_before_id))
     ORDER BY m.created_at DESC, m.id DESC
     LIMIT least(greatest(p_limit, 1), 101);
END $$;
REVOKE ALL ON FUNCTION support_ticket_messages(uuid, timestamptz, uuid, integer) FROM PUBLIC;

-- 6 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION send_feedback(p_client uuid, p_rating smallint, p_text text,
                                         p_screen text, p_platform platform_t, p_app_version text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_member uuid := support_member(); v_done uuid; v_id uuid;
BEGIN
  v_done := support_claim_client_id(v_member, p_client, 'feedback');
  IF v_done IS NOT NULL THEN
    RETURN v_done;
  END IF;
  INSERT INTO feedback (user_id, rating, text, screen_code, platform, app_version)
  VALUES (v_member, p_rating, p_text, p_screen, p_platform, p_app_version)
  RETURNING id INTO v_id;
  UPDATE support_client_ids SET target_id = v_id WHERE user_id = v_member AND client_id = p_client;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION send_feedback(uuid, smallint, text, text, platform_t, text) FROM PUBLIC;
