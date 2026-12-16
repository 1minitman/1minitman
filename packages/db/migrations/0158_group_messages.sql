-- 0158 · MOD-12-API-06 (P-0561; TRX-345; MOD-12 plan §4.1 messages, read, reactions, §4.3 rules
-- 10–14, 19, 20, 24; GAP-MOD12-02, GAP-MOD12-17; GAP-MOD12-36 to GAP-MOD12-41; api-coordinator
-- 15 Dec 2026).
-- Phase: expand.
--
-- The group message paths. Members write nothing on group_messages and cannot set unread_count
-- (0135, roles.sql), so each path is a definer with the search path pinned and the 0007 actor
-- guard. A post takes the group row FOR SHARE (posts do not wait on each other; a pause, which
-- updates the row, waits for them).
--
-- 1. group_messages_integrity (trigger, every role), as 0087 does for chat (TRX-262, GAP-MOD08-31):
--    a delete is final, and a body never changes after the send; it may become NULL only on a row
--    already deleted, for an erasure job (which must leave a body under a report or a legal hold).
--      55000 'message delete is final' / 'message body is final'
-- 2. send_group_message(member, group, client_msg_id, body, reply_to, safety_flags)
--    → (message_id, created_at, replayed). Refusals:
--      'not found' (P0002)            a group not listed nor the member's own, or whose owner is in a
--                                     blocked pair with them (rule 19, as the read); a reply_to that
--                                     is not a message of this group they can see
--      'group role required' (42501)  not an active member; a plain member where post_rule = admins
--      'client id reused' (22023)     the client id was used for another group (rule 13)
--      'group paused' (55000)
--      'restricted' (42501)           a live restriction with scope group_posts (rule 11)
--      'body length' (22023)          empty, or past the lesser of groups.message_max_chars (read
--                                     here) and the 2,000 ceiling (rule 12)
--    The client id row is written first: a retry with the same id answers the original, replayed
--    (rule 13). Every other active member not in a blocked pair with the sender gets
--    unread_count + 1 in the same transaction (rule 14). The groups.post entitlement and the abuse
--    rules run in the API before this call (rules 10, 12); safety_flags carries their warnings.
-- 3. list_group_messages(member, group, before_at, before_id, limit): newest first by
--    (created_at, id); never a message whose sender is in a blocked pair with the member (rule 19);
--    a deleted message has no body and no reactions; reactions as [{emoji, count, mine}] without
--    blocked reactors (GAP-MOD12-19). An active member only.
-- 4. delete_group_message(member, group, message) → (deleted, deleted_at): the sender, the owner or
--    an admin (GAP-MOD12-02, TRX-037). As chat (0087): deleted_at and deleted_by are set once (a
--    repeat answers false), the body is kept; each active member who had not read it (joined
--    before it, last_read_at before it, not in a blocked pair with the sender) gets
--    unread_count − 1 (GAP-MOD12-40).
-- 5. mark_group_read(member, group, message) → (last_read_at, unread_count): the message is one of
--    this group's the member can see ('message not in group', 22023); the position only moves
--    forward; unread_count is recounted as the undeleted messages from others they can see after
--    it, since they joined (GAP-MOD12-17).
-- 6. set_group_reaction(member, group, message, emoji) → reactions; remove_group_reaction(member,
--    group, message): one emoji per member per message, any active member (rule 20), on a message
--    they can see and not deleted. The emoji must be in groups.reaction_set: while that is not set
--    (TRX-101, the owner's list), setting answers 'reactions unavailable' (55000; GAP-MOD12-36);
--    an emoji not in it is 'emoji not allowed' (22023). Removing always works; a paused group
--    refuses setting ('group paused').
-- 7. Seed: groups.reaction_set, json, public, not set (null) until the owner's list (GAP-MOD12-36).
-- 8. group_message_audience(member, group, message) → user ids: who a frame about the message goes
--    to: the group's active members not in a blocked pair with its sender (rule 19), whoever the
--    actor is (a manager deleting someone's message is not the sender). The actor must reach the
--    room. Read in a definer: a member's row security hides the actor's own blocked pairs instead.
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: EXECUTE is granted there (app_api).
--   * Every statement is safe to run a second time.

-- ---------------------------------------------------------------------------------------------
-- 1. group_messages_integrity
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION group_messages_integrity() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
    RAISE EXCEPTION 'message delete is final' USING ERRCODE = '55000';
  END IF;
  IF NEW.body IS DISTINCT FROM OLD.body
     AND NOT (NEW.body IS NULL AND NEW.deleted_at IS NOT NULL) THEN
    RAISE EXCEPTION 'message body is final' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;
COMMENT ON FUNCTION group_messages_integrity() IS
  'group_messages: a delete is final and a body never changes after the send (NULL allowed only on a deleted row, for erasure). Every role. As 0087 for chat. Migration 0158 (P-0561, TRX-345).';
REVOKE ALL ON FUNCTION group_messages_integrity() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_group_messages_integrity ON group_messages;
CREATE TRIGGER trg_group_messages_integrity BEFORE UPDATE OF body, deleted_at ON group_messages
  FOR EACH ROW EXECUTE FUNCTION group_messages_integrity();

-- ---------------------------------------------------------------------------------------------
-- Helpers (no app role may call them).
-- ---------------------------------------------------------------------------------------------
-- The group as a member may reach it for messages: the row is locked FOR SHARE (the caller reads
-- it after), or 'not found' / 'group role required' as the read and the membership paths answer.
-- Answers the caller's role.
CREATE OR REPLACE FUNCTION group_message_room(p_member uuid, p_group uuid)
RETURNS group_role_t
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE g groups; v_role group_role_t;
BEGIN
  SELECT * INTO g FROM groups WHERE id = p_group FOR SHARE;
  IF NOT FOUND OR g.deleted_at IS NOT NULL OR g.status IN ('pending_review', 'removed', 'deleted')
     OR is_blocked_pair(p_member, g.owner_id) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  SELECT gm.role INTO v_role FROM group_members gm
   WHERE gm.group_id = p_group AND gm.user_id = p_member AND gm.status = 'active';
  IF v_role IS NULL THEN
    IF g.join_rule = 'invite' THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
    END IF;
    RAISE EXCEPTION 'group role required' USING ERRCODE = '42501';
  END IF;
  RETURN v_role;
END $$;
REVOKE ALL ON FUNCTION group_message_room(uuid, uuid) FROM PUBLIC;

-- The reactions of a message as a viewer sees them: no blocked reactor (rule 19), no reactor ids
-- (GAP-MOD12-19); most used first, then by emoji.
CREATE OR REPLACE FUNCTION group_message_reaction_summary(p_viewer uuid, p_group uuid, p_message uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('emoji', s.emoji, 'count', s.n, 'mine', s.mine)
                            ORDER BY s.n DESC, s.emoji), '[]'::jsonb)
    FROM (SELECT r.emoji, count(*)::int AS n, bool_or(r.user_id = p_viewer) AS mine
            FROM group_message_reactions r
           WHERE r.group_id = p_group AND r.message_id = p_message
             AND (r.user_id = p_viewer OR NOT is_blocked_pair(p_viewer, r.user_id))
           GROUP BY r.emoji) s;
$$;
REVOKE ALL ON FUNCTION group_message_reaction_summary(uuid, uuid, uuid) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 2. send_group_message()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION send_group_message(p_member uuid, p_group uuid, p_client_msg_id uuid,
                                              p_body text, p_reply_to uuid, p_safety_flags text[])
RETURNS TABLE (message_id uuid, created_at timestamptz, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  g groups; v_role group_role_t;
  v_id uuid := uuid_v7(); v_now timestamptz := now(); v_known group_message_client_ids%ROWTYPE;
  v_max int := least(greatest(group_config_int('groups.message_max_chars', 2000), 1), 2000);
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  v_role := group_message_room(p_member, p_group);
  SELECT * INTO g FROM groups WHERE id = p_group;
  -- Rule 13: the client id first; a retry answers the original.
  INSERT INTO group_message_client_ids (sender_id, client_msg_id, group_id, message_id, created_at)
  VALUES (p_member, p_client_msg_id, p_group, v_id, v_now)
  ON CONFLICT (sender_id, client_msg_id) DO NOTHING;
  IF NOT FOUND THEN
    SELECT * INTO v_known FROM group_message_client_ids k
     WHERE k.sender_id = p_member AND k.client_msg_id = p_client_msg_id;
    IF v_known.group_id IS DISTINCT FROM p_group THEN
      RAISE EXCEPTION 'client id reused' USING ERRCODE = '22023';
    END IF;
    RETURN QUERY SELECT m.id, m.created_at, true FROM group_messages m
                  WHERE m.group_id = p_group AND m.id = v_known.message_id;
    RETURN;
  END IF;
  IF g.status = 'paused' THEN
    RAISE EXCEPTION 'group paused' USING ERRCODE = '55000';
  END IF;
  IF g.post_rule = 'admins' AND v_role = 'member' THEN
    RAISE EXCEPTION 'group role required' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM account_restrictions r
              WHERE r.user_id = p_member AND r.lifted_at IS NULL AND r.starts_at <= now()
                AND (r.ends_at IS NULL OR r.ends_at > now()) AND 'group_posts' = ANY (r.scope)) THEN
    RAISE EXCEPTION 'restricted' USING ERRCODE = '42501';
  END IF;
  IF p_body IS NULL OR char_length(btrim(p_body)) = 0 OR char_length(p_body) > v_max THEN
    RAISE EXCEPTION 'body length' USING ERRCODE = '22023';
  END IF;
  IF p_reply_to IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM group_messages x
        WHERE x.group_id = p_group AND x.id = p_reply_to
          AND (x.sender_id IS NULL OR NOT is_blocked_pair(p_member, x.sender_id))) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO group_messages (group_id, id, created_at, sender_id, kind, body, reply_to_id, safety_flags)
  VALUES (p_group, v_id, v_now, p_member, 'text', p_body, p_reply_to, coalesce(p_safety_flags, '{}'));
  -- Rule 14: one more unread for every other active member who can see it.
  UPDATE group_members gm SET unread_count = gm.unread_count + 1
   WHERE gm.group_id = p_group AND gm.status = 'active' AND gm.user_id <> p_member
     AND NOT is_blocked_pair(p_member, gm.user_id);
  RETURN QUERY SELECT v_id, v_now, false;
END $$;
REVOKE ALL ON FUNCTION send_group_message(uuid, uuid, uuid, text, uuid, text[]) FROM PUBLIC;
COMMENT ON FUNCTION send_group_message(uuid, uuid, uuid, text, uuid, text[]) IS
  'An active member posts to a group (P-0561, TRX-345; rules 10–14, 19): the client id first (a retry answers the original), the pause, post rule, group_posts restriction and groups.message_max_chars, then the message and unread + 1 for the others who can see it.';

-- ---------------------------------------------------------------------------------------------
-- 3. list_group_messages()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION list_group_messages(p_member uuid, p_group uuid, p_before_at timestamptz,
                                               p_before_id uuid, p_limit int)
RETURNS TABLE (id uuid, created_at timestamptz, sender_id uuid, sender_nickname text, kind text,
               body text, reply_to_id uuid, meetup_id uuid, is_pinned boolean,
               deleted_at timestamptz, reactions jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  PERFORM group_message_room(p_member, p_group);
  RETURN QUERY
  SELECT m.id, m.created_at, m.sender_id, p.nickname, m.kind::text,
         CASE WHEN m.deleted_at IS NULL THEN m.body END,
         m.reply_to_id, m.meetup_id, m.is_pinned, m.deleted_at,
         CASE WHEN m.deleted_at IS NULL THEN group_message_reaction_summary(p_member, p_group, m.id)
              ELSE '[]'::jsonb END
    FROM group_messages m
    LEFT JOIN profiles p ON p.user_id = m.sender_id
   WHERE m.group_id = p_group
     AND (m.sender_id IS NULL OR NOT is_blocked_pair(p_member, m.sender_id))
     AND (p_before_at IS NULL OR (m.created_at, m.id) < (p_before_at, p_before_id))
   ORDER BY m.created_at DESC, m.id DESC
   LIMIT least(greatest(coalesce(p_limit, 20), 1), 101);
END $$;
REVOKE ALL ON FUNCTION list_group_messages(uuid, uuid, timestamptz, uuid, int) FROM PUBLIC;
COMMENT ON FUNCTION list_group_messages(uuid, uuid, timestamptz, uuid, int) IS
  'An active member''s page of a group''s messages, newest first by (created_at, id) (P-0561, TRX-345; rules 19, 23): no blocked sender, a deleted message without body or reactions, reactions without blocked reactors.';

-- ---------------------------------------------------------------------------------------------
-- 4. delete_group_message()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION delete_group_message(p_member uuid, p_group uuid, p_message uuid)
RETURNS TABLE (deleted boolean, deleted_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
DECLARE g groups; v_role group_role_t; m group_messages%ROWTYPE; v_now timestamptz := now();
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  v_role := group_message_room(p_member, p_group);
  SELECT * INTO g FROM groups WHERE id = p_group;
  SELECT * INTO m FROM group_messages x WHERE x.group_id = p_group AND x.id = p_message FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  -- The sender, the owner or an admin (TRX-037); a block shields no message from its managers.
  IF m.sender_id IS DISTINCT FROM p_member AND v_role = 'member' THEN
    RAISE EXCEPTION 'group role required' USING ERRCODE = '42501';
  END IF;
  IF m.deleted_at IS NOT NULL THEN
    RETURN QUERY SELECT false, m.deleted_at;
    RETURN;
  END IF;
  UPDATE group_messages x SET deleted_at = v_now, deleted_by = p_member
   WHERE x.group_id = p_group AND x.id = m.id AND x.created_at = m.created_at;
  -- As chat (0087): one fewer unread for each member who had not read it (GAP-MOD12-40).
  UPDATE group_members gm SET unread_count = greatest(gm.unread_count - 1, 0)
   WHERE gm.group_id = p_group AND gm.status = 'active' AND gm.user_id IS DISTINCT FROM m.sender_id
     AND gm.joined_at <= m.created_at
     AND (gm.last_read_at IS NULL OR gm.last_read_at < m.created_at)
     -- The pair test of is_blocked_pair() (0071), read here: the actor may be a manager, not the sender.
     AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.unblocked_at IS NULL
                      AND ((b.blocker_id = m.sender_id AND b.blocked_id = gm.user_id)
                           OR (b.blocker_id = gm.user_id AND b.blocked_id = m.sender_id)));
  RETURN QUERY SELECT true, v_now;
END $$;
REVOKE ALL ON FUNCTION delete_group_message(uuid, uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION delete_group_message(uuid, uuid, uuid) IS
  'The sender, the owner or an admin deletes a group message (P-0561, TRX-345; GAP-MOD12-02, TRX-037), as chat does (0087, TRX-262): deleted_at set once, the body kept, unread − 1 for those who had not read it.';

-- ---------------------------------------------------------------------------------------------
-- 5. mark_group_read()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION mark_group_read(p_member uuid, p_group uuid, p_message uuid)
RETURNS TABLE (last_read_at timestamptz, unread_count int)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
DECLARE v_at timestamptz; v_joined timestamptz; v_read timestamptz; v_n int;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  PERFORM group_message_room(p_member, p_group);
  SELECT x.created_at INTO v_at FROM group_messages x
   WHERE x.group_id = p_group AND x.id = p_message
     AND (x.sender_id IS NULL OR NOT is_blocked_pair(p_member, x.sender_id));
  IF v_at IS NULL THEN
    RAISE EXCEPTION 'message not in group' USING ERRCODE = '22023';
  END IF;
  SELECT gm.joined_at, gm.last_read_at INTO v_joined, v_read FROM group_members gm
   WHERE gm.group_id = p_group AND gm.user_id = p_member FOR UPDATE;
  v_read := greatest(coalesce(v_read, v_at), v_at);
  SELECT count(*)::int INTO v_n FROM group_messages x
   WHERE x.group_id = p_group AND x.created_at > v_read AND x.created_at >= coalesce(v_joined, '-infinity')
     AND x.deleted_at IS NULL AND x.sender_id IS DISTINCT FROM p_member
     AND (x.sender_id IS NULL OR NOT is_blocked_pair(p_member, x.sender_id));
  UPDATE group_members gm SET last_read_at = v_read, unread_count = v_n
   WHERE gm.group_id = p_group AND gm.user_id = p_member;
  RETURN QUERY SELECT v_read, v_n;
END $$;
REVOKE ALL ON FUNCTION mark_group_read(uuid, uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION mark_group_read(uuid, uuid, uuid) IS
  'An active member''s read position in a group (P-0561, TRX-345; GAP-MOD12-17): forward only; unread_count recounted as the undeleted messages from others they can see after it, since they joined.';

-- ---------------------------------------------------------------------------------------------
-- 6. set_group_reaction() / remove_group_reaction()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION set_group_reaction(p_member uuid, p_group uuid, p_message uuid, p_emoji text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE g groups; v_role group_role_t; v_set jsonb; v_at timestamptz;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  v_role := group_message_room(p_member, p_group);
  SELECT * INTO g FROM groups WHERE id = p_group;
  SELECT x.created_at INTO v_at FROM group_messages x
   WHERE x.group_id = p_group AND x.id = p_message AND x.deleted_at IS NULL
     AND (x.sender_id IS NULL OR NOT is_blocked_pair(p_member, x.sender_id));
  IF v_at IS NULL THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF g.status = 'paused' THEN
    RAISE EXCEPTION 'group paused' USING ERRCODE = '55000';
  END IF;
  -- GAP-MOD12-36: the owner's list (TRX-101), never a list in code.
  SELECT value INTO v_set FROM remote_config WHERE key = 'groups.reaction_set';
  IF v_set IS NULL OR jsonb_typeof(v_set) <> 'array' OR jsonb_array_length(v_set) = 0 THEN
    RAISE EXCEPTION 'reactions unavailable' USING ERRCODE = '55000';
  END IF;
  IF NOT (v_set ? p_emoji) THEN
    RAISE EXCEPTION 'emoji not allowed' USING ERRCODE = '22023';
  END IF;
  INSERT INTO group_message_reactions (group_id, message_id, message_created_at, user_id, emoji)
  VALUES (p_group, p_message, v_at, p_member, p_emoji)
  ON CONFLICT (group_id, message_id, user_id) DO UPDATE SET emoji = EXCLUDED.emoji;
  RETURN group_message_reaction_summary(p_member, p_group, p_message);
END $$;
REVOKE ALL ON FUNCTION set_group_reaction(uuid, uuid, uuid, text) FROM PUBLIC;
COMMENT ON FUNCTION set_group_reaction(uuid, uuid, uuid, text) IS
  'An active member''s one reaction to a group message (P-0561, TRX-345; rule 20): an emoji of groups.reaction_set, refused while that is not set (GAP-MOD12-36). Answers the reactions without reactor ids.';

CREATE OR REPLACE FUNCTION remove_group_reaction(p_member uuid, p_group uuid, p_message uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  PERFORM group_message_room(p_member, p_group);
  IF NOT EXISTS (SELECT 1 FROM group_messages x
                  WHERE x.group_id = p_group AND x.id = p_message
                    AND (x.sender_id IS NULL OR NOT is_blocked_pair(p_member, x.sender_id))) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  DELETE FROM group_message_reactions r
   WHERE r.group_id = p_group AND r.message_id = p_message AND r.user_id = p_member;
  RETURN group_message_reaction_summary(p_member, p_group, p_message);
END $$;
REVOKE ALL ON FUNCTION remove_group_reaction(uuid, uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION remove_group_reaction(uuid, uuid, uuid) IS
  'An active member takes back their reaction to a group message (P-0561, TRX-345; rule 20); always allowed, safe to repeat.';

-- ---------------------------------------------------------------------------------------------
-- 8. group_message_audience()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION group_message_audience(p_member uuid, p_group uuid, p_message uuid)
RETURNS TABLE (user_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
DECLARE v_sender uuid; v_found boolean;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  PERFORM group_message_room(p_member, p_group);
  SELECT m.sender_id, true INTO v_sender, v_found FROM group_messages m
   WHERE m.group_id = p_group AND m.id = p_message;
  IF NOT coalesce(v_found, false) THEN
    RETURN;
  END IF;
  -- Rule 19, with the pair test of is_blocked_pair() (0071): the actor need not be the sender.
  RETURN QUERY
  SELECT gm.user_id FROM group_members gm
   WHERE gm.group_id = p_group AND gm.status = 'active'
     AND (v_sender IS NULL
          OR NOT EXISTS (SELECT 1 FROM blocks b WHERE b.unblocked_at IS NULL
                          AND ((b.blocker_id = v_sender AND b.blocked_id = gm.user_id)
                               OR (b.blocker_id = gm.user_id AND b.blocked_id = v_sender))));
END $$;
REVOKE ALL ON FUNCTION group_message_audience(uuid, uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION group_message_audience(uuid, uuid, uuid) IS
  'Who a realtime frame about a group message goes to (P-0561, TRX-345; rule 19): the active members not in a blocked pair with its sender, whoever the acting member is.';

-- ---------------------------------------------------------------------------------------------
-- 7. groups.reaction_set: the owner's list (TRX-101); not set until then (GAP-MOD12-36).
-- ---------------------------------------------------------------------------------------------
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, group_key) VALUES
 ('groups.reaction_set','null','json','The emoji members may react with in groups (an array of strings); reactions are refused while not set',true,'GAP-MOD12-36','groups')
ON CONFLICT (key) DO NOTHING;
