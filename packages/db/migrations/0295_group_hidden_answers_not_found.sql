-- 0295 · MOD-12 follow-up (P-1018; TRX-794; P-1010 findings 3, 4 and 5): a group hidden from a
-- member answers them as not found everywhere, never with a reason only a visible group could
-- have. Phase: expand; functions only.
--
--   * group_hidden_from(): the read's rule (0135 groups_member_read, and the owner block of the
--     detail read) as a function of a member and a group.
--   * join_group(): a hidden group (invite-only to a non-invitee, paused or pending review to an
--     outsider, a blocked owner) is not found before any refusal (paused, badge, invite only).
--     Members keep their answers.
--   * group_message_room(), group_manage_room(), list_group_members(): a non-member gets 403
--     `group role required` only for a group the read shows them; a hidden one is not found.
--     group_manage_room() also refuses a blocked pair with the owner as not found, as the other
--     room checks do.
--   * delete_group_message(): for a plain member, a blocked sender's message is not found, as
--     react, read and pin do (the member's row policies already hid it at the API; P-1010's
--     finding 5 was the function read alone). Managers keep TRX-037.
--
-- Each function is its latest body (0146, 0158, 0175, 0149, 0171) with only that change; owners,
-- grants and security settings are unchanged (CREATE OR REPLACE keeps them).
--
-- Run notes
--   * Safe on a live database and to run a second time.
--   * Down: the earlier definitions; then DROP FUNCTION group_hidden_from(uuid, groups).

-- Whether the group is hidden from the member: the negation of 0135's groups_member_read policy,
-- written for a member passed in (the definers below run without it), plus the owner block the
-- read applies (groups-store detail). A row of any status in group_members counts, as
-- group_member_status() does in the policy.
CREATE OR REPLACE FUNCTION group_hidden_from(p_member uuid, g groups)
RETURNS boolean
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT NOT ((g.status = 'active' AND g.deleted_at IS NULL AND g.join_rule <> 'invite')
              OR g.owner_id = p_member
              OR EXISTS (SELECT 1 FROM group_members gm
                          WHERE gm.group_id = g.id AND gm.user_id = p_member)
              OR EXISTS (SELECT 1 FROM group_invites i
                          WHERE i.group_id = g.id AND i.invitee_id = p_member
                            AND i.status = 'pending'))
      OR (g.owner_id <> p_member AND is_blocked_pair(p_member, g.owner_id));
$$;
REVOKE ALL ON FUNCTION group_hidden_from(uuid, groups) FROM PUBLIC;

CREATE OR REPLACE FUNCTION join_group(p_member uuid, p_group uuid)
RETURNS group_member_status_t
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE g groups%ROWTYPE; v_mine group_members%ROWTYPE; v_role member_role_t; v_status group_member_status_t;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO g FROM groups WHERE id = p_group FOR UPDATE;
  IF NOT FOUND OR g.deleted_at IS NOT NULL OR g.status IN ('pending_review', 'removed', 'deleted')
     OR is_blocked_pair(p_member, g.owner_id) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  -- P-1018: a group the read hides from this member (invite-only, paused, no row) is not found,
  -- before any reason a visible group would give.
  IF group_hidden_from(p_member, g) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  SELECT * INTO v_mine FROM group_members WHERE group_id = p_group AND user_id = p_member FOR UPDATE;
  IF FOUND AND v_mine.status IN ('active', 'pending_approval') THEN
    RETURN v_mine.status;
  END IF;
  IF FOUND AND v_mine.status = 'banned' THEN
    RAISE EXCEPTION 'banned' USING ERRCODE = '42501';
  END IF;
  IF g.status = 'paused' THEN
    RAISE EXCEPTION 'group paused' USING ERRCODE = '55000';
  END IF;
  SELECT u.role INTO v_role FROM users u WHERE u.id = p_member;
  IF v_role IS NULL OR v_role NOT IN ('ACTIVE', 'CLASSIC', 'SUPER') THEN
    RAISE EXCEPTION 'badge required' USING ERRCODE = '42501';
  END IF;
  IF g.join_rule = 'invite' THEN
    RAISE EXCEPTION 'invite only' USING ERRCODE = '42501';
  END IF;

  -- GAP-MOD12-28: a member a manager removed waits for the managers, whatever the rule.
  IF g.join_rule = 'ask' OR v_mine.status IS NOT DISTINCT FROM 'removed' THEN
    v_status := 'pending_approval';
  ELSE
    IF g.member_count >= group_member_cap(g.max_members) THEN
      RAISE EXCEPTION 'group full' USING ERRCODE = '53400';
    END IF;
    v_status := 'active';
  END IF;

  INSERT INTO group_members (group_id, user_id, role, status, requested_at, joined_at, left_at,
                             removed_by, removed_by_admin)
  VALUES (p_group, p_member, 'member', v_status,
          CASE WHEN v_status = 'pending_approval' THEN now() END,
          CASE WHEN v_status = 'active' THEN now() END, NULL, NULL, NULL)
  ON CONFLICT (group_id, user_id) DO UPDATE SET
    role = 'member', status = EXCLUDED.status, requested_at = EXCLUDED.requested_at,
    joined_at = EXCLUDED.joined_at, left_at = NULL, removed_by = NULL, removed_by_admin = NULL;
  IF v_status = 'active' THEN
    UPDATE groups SET member_count = member_count + 1 WHERE id = p_group;
  END IF;
  RETURN v_status;
END $$;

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
    -- P-1018: hidden from the member (as the read hides it): not found; else not their room.
    IF group_hidden_from(p_member, g) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
    END IF;
    RAISE EXCEPTION 'group role required' USING ERRCODE = '42501';
  END IF;
  RETURN v_role;
END $$;

CREATE OR REPLACE FUNCTION group_manage_room(p_member uuid, p_group uuid)
RETURNS group_role_t
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE g groups; v_role group_role_t;
BEGIN
  SELECT * INTO g FROM groups WHERE id = p_group FOR UPDATE;
  -- P-1018: and a blocked pair with the owner, as every other room check.
  IF NOT FOUND OR g.deleted_at IS NOT NULL OR g.status IN ('removed', 'deleted')
     OR is_blocked_pair(p_member, g.owner_id) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  SELECT gm.role INTO v_role FROM group_members gm
   WHERE gm.group_id = p_group AND gm.user_id = p_member AND gm.status = 'active';
  IF v_role IS NULL THEN
    -- P-1018: hidden from the member (as the read hides it): not found; else not their room.
    IF group_hidden_from(p_member, g) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
    END IF;
    RAISE EXCEPTION 'group role required' USING ERRCODE = '42501';
  END IF;
  RETURN v_role;
END $$;

CREATE OR REPLACE FUNCTION list_group_members(p_member uuid, p_group uuid, p_status group_member_status_t,
                                              p_after_rank int, p_after_at timestamptz,
                                              p_after_id uuid, p_limit int)
RETURNS TABLE (user_id uuid, nickname text, role group_role_t, status group_member_status_t,
               joined_at timestamptz, requested_at timestamptz, sort_rank int, sort_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
DECLARE g groups%ROWTYPE; v_mine group_members%ROWTYPE;
        v_status group_member_status_t := coalesce(p_status, 'active');
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  IF v_status NOT IN ('active', 'pending_approval') THEN
    RAISE EXCEPTION 'status must be active or pending_approval' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO g FROM groups WHERE id = p_group;
  IF NOT FOUND OR g.deleted_at IS NOT NULL OR g.status IN ('removed', 'deleted')
     OR is_blocked_pair(p_member, g.owner_id) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  SELECT * INTO v_mine FROM group_members gm
   WHERE gm.group_id = p_group AND gm.user_id = p_member AND gm.status = 'active';
  IF NOT FOUND THEN
    -- P-1018: 403 only for a group the read shows this member; a hidden one is not found.
    IF NOT group_hidden_from(p_member, g) THEN
      RAISE EXCEPTION 'group role required' USING ERRCODE = '42501';
    END IF;
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_status = 'pending_approval' AND v_mine.role = 'member' THEN
    RAISE EXCEPTION 'group role required' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT s.user_id, s.nickname, s.role, s.status, s.joined_at, s.requested_at, s.sort_rank, s.sort_at
      FROM (SELECT gm.user_id, pr.nickname::text AS nickname, gm.role, gm.status, gm.joined_at,
                   gm.requested_at,
                   CASE WHEN v_status = 'pending_approval' THEN 0
                        ELSE CASE gm.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END END AS sort_rank,
                   coalesce(CASE WHEN v_status = 'pending_approval' THEN gm.requested_at ELSE gm.joined_at END,
                            'epoch'::timestamptz) AS sort_at
              FROM group_members gm LEFT JOIN profiles pr ON pr.user_id = gm.user_id
             WHERE gm.group_id = p_group AND gm.status = v_status
               AND (gm.user_id = p_member OR NOT is_blocked_pair(p_member, gm.user_id))) s
     WHERE p_after_id IS NULL OR (s.sort_rank, s.sort_at, s.user_id) > (p_after_rank, p_after_at, p_after_id)
     ORDER BY s.sort_rank, s.sort_at, s.user_id
     LIMIT least(greatest(coalesce(p_limit, 1), 1), 51);
END $$;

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
  -- P-1018: for a plain member, a blocked sender's message is not found, as for react, read and
  -- pin (the member's row policies already hide it; this states it here too). The owner and the
  -- admins keep TRX-037: a block shields no message from its managers.
  SELECT * INTO m FROM group_messages x
   WHERE x.group_id = p_group AND x.id = p_message
     AND (v_role <> 'member' OR x.sender_id IS NULL OR x.sender_id = p_member
          OR NOT is_blocked_pair(p_member, x.sender_id))
   FOR UPDATE;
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
