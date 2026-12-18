-- 0171 · MOD-12-API-07 (P-0576; TRX-361; MOD-12 plan §2 (MOD-13 boundary) and the MOD-12-API-07
-- row; GAP-MOD12-42 onward; api-coordinator 15 Dec 2026).
-- Phase: expand.
--
-- The group system message: the card MOD-13 posts for a group meet-up (D13's pinned event card, GC5's
-- slot), through postGroupSystemMessage(groupId, { meetupId, pinned }) [MOD-12 plan §2].
--
-- 1. idx_group_msgs_meetup: a group's cards by meet-up (one card per group and meet-up).
-- 2. post_group_system_message(actor, group, meetup, pinned) → (message_id, created_at, replayed):
--    a definer with the 0007 actor guard. The actor is the member whose action MOD-13 carries out
--    (create_meetup: who may create a group meet-up is MOD-13's rule), and must reach the room as
--    0158's paths do ('not found' / 'group role required'); a paused group refuses ('group paused').
--    The actor is the meet-up's creator, or the group's owner or an admin ('group role required';
--    api-coordinator, 15 Dec 2026, from reviewer-agent on #566).
--    The meet-up must be this group's, kind 'group', not cancelled ('not found'). The row is kind
--    'system', no sender, no body, meetup_id set and is_pinned as asked. One card per group and
--    meet-up: a repeat answers the card already there (replayed). No unread count moves.
-- 3. mark_group_read() and delete_group_message() (0158) again, with system rows left out of the
--    unread recount and the delete decrement: a card never counted as unread.
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: EXECUTE is granted there (app_api).
--   * Every statement is safe to run a second time.

-- ---------------------------------------------------------------------------------------------
-- 1. idx_group_msgs_meetup
-- ---------------------------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_group_msgs_meetup ON group_messages (group_id, meetup_id)
  WHERE meetup_id IS NOT NULL;

-- ---------------------------------------------------------------------------------------------
-- 2. post_group_system_message()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION post_group_system_message(p_actor uuid, p_group uuid, p_meetup uuid,
                                                     p_pinned boolean)
RETURNS TABLE (message_id uuid, created_at timestamptz, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
DECLARE g groups; v_role group_role_t; v_creator uuid; v_known group_messages%ROWTYPE;
  v_id uuid := uuid_v7(); v_now timestamptz := now();
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_actor IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  v_role := group_message_room(p_actor, p_group);
  SELECT * INTO g FROM groups WHERE id = p_group;
  IF g.status = 'paused' THEN
    RAISE EXCEPTION 'group paused' USING ERRCODE = '55000';
  END IF;
  SELECT mt.created_by INTO v_creator FROM meetups mt
   WHERE mt.id = p_meetup AND mt.kind = 'group' AND mt.group_id = p_group
     AND mt.cancelled_at IS NULL AND mt.status <> 'cancelled';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  -- The meet-up's creator, or the group's owner or an admin (api-coordinator, 15 Dec 2026).
  IF p_actor IS DISTINCT FROM v_creator AND v_role = 'member' THEN
    RAISE EXCEPTION 'group role required' USING ERRCODE = '42501';
  END IF;
  -- One card per group and meet-up: concurrent posts of the same card wait for each other here.
  PERFORM pg_advisory_xact_lock(hashtextextended('group_card:' || p_group::text || ':' || p_meetup::text, 0));
  SELECT * INTO v_known FROM group_messages x
   WHERE x.group_id = p_group AND x.meetup_id = p_meetup AND x.kind = 'system'
   ORDER BY x.created_at, x.id LIMIT 1;
  IF FOUND THEN
    RETURN QUERY SELECT v_known.id, v_known.created_at, true;
    RETURN;
  END IF;
  INSERT INTO group_messages (group_id, id, created_at, sender_id, kind, body, meetup_id, is_pinned)
  VALUES (p_group, v_id, v_now, NULL, 'system', NULL, p_meetup, coalesce(p_pinned, false));
  RETURN QUERY SELECT v_id, v_now, false;
END $$;
REVOKE ALL ON FUNCTION post_group_system_message(uuid, uuid, uuid, boolean) FROM PUBLIC;
COMMENT ON FUNCTION post_group_system_message(uuid, uuid, uuid, boolean) IS
  'The system card of a group meet-up (P-0576, TRX-361; MOD-12 plan §2): kind system, no sender or body, meetup_id and is_pinned; one per group and meet-up (a repeat answers it); no unread count moves. The actor reaches the room and is the meet-up''s creator or an owner or admin; the meet-up is this group''s and not cancelled.';

-- ---------------------------------------------------------------------------------------------
-- 3. delete_group_message() and mark_group_read(): system rows never count as unread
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
  -- As chat (0087): one fewer unread for each member who had not read it (GAP-MOD12-40). A system
  -- row (0171) never counted as unread, so its delete lowers nothing.
  IF m.kind <> 'system' THEN
    UPDATE group_members gm SET unread_count = greatest(gm.unread_count - 1, 0)
     WHERE gm.group_id = p_group AND gm.status = 'active' AND gm.user_id IS DISTINCT FROM m.sender_id
       AND gm.joined_at <= m.created_at
       AND (gm.last_read_at IS NULL OR gm.last_read_at < m.created_at)
       -- The pair test of is_blocked_pair() (0071), read here: the actor may be a manager, not the sender.
       AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.unblocked_at IS NULL
                        AND ((b.blocker_id = m.sender_id AND b.blocked_id = gm.user_id)
                             OR (b.blocker_id = gm.user_id AND b.blocked_id = m.sender_id)));
  END IF;
  RETURN QUERY SELECT true, v_now;
END $$;
REVOKE ALL ON FUNCTION delete_group_message(uuid, uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION delete_group_message(uuid, uuid, uuid) IS
  'The sender, the owner or an admin deletes a group message (P-0561, TRX-345; GAP-MOD12-02, TRX-037), as chat does (0087, TRX-262): deleted_at set once, the body kept, unread − 1 for those who had not read it (never for a system row, 0171).';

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
     AND x.deleted_at IS NULL AND x.kind <> 'system' AND x.sender_id IS DISTINCT FROM p_member
     AND (x.sender_id IS NULL OR NOT is_blocked_pair(p_member, x.sender_id));
  UPDATE group_members gm SET last_read_at = v_read, unread_count = v_n
   WHERE gm.group_id = p_group AND gm.user_id = p_member;
  RETURN QUERY SELECT v_read, v_n;
END $$;
REVOKE ALL ON FUNCTION mark_group_read(uuid, uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION mark_group_read(uuid, uuid, uuid) IS
  'An active member''s read position in a group (P-0561, TRX-345; GAP-MOD12-17): forward only; unread_count recounted as the undeleted messages from others they can see after it, since they joined; system rows (0171) never count.';

