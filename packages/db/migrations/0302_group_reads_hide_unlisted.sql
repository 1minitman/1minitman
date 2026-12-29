-- 0302 · P-1031 (TRX-807; MOD-12): group reads show no member the viewer may not see elsewhere.
-- Phase: function bodies.
--
-- A member who is hidden (profiles.is_hidden, as profiles_read), or whose account is banned,
-- suspended, leaving (deletion_pending) or deleted, was still named by the group definers, which
-- run with the owner's rights and so skip profiles_read:
-- 1. member_listed(user): the one rule, true for a live account with a profile that is not hidden.
-- 2. group_invite_reachable(): now that rule. It only allowed active and restricted accounts, so a
--    hidden profile was still offered (list_invite_candidates) and invited (send_group_invites,
--    which now answers `unavailable`).
-- 3. list_group_members() (latest body 0295): such members are not listed; the caller's own row
--    always is.
-- 4. list_group_messages() (0158) and list_group_pinned() (0175): their messages stay, with no
--    nickname, as the RLS-bound single read gives none.
-- Each function is redefined from its latest body and changed only where marked P-1031.
--
-- Run notes
--   * Safe to run a second time (CREATE OR REPLACE).
--   * Down: the 0149, 0295, 0158 and 0175 bodies; then DROP FUNCTION member_listed(uuid).

CREATE OR REPLACE FUNCTION member_listed(p_user uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM users u JOIN profiles p ON p.user_id = u.id
                  WHERE u.id = p_user AND u.deleted_at IS NULL
                    AND u.status IN ('active', 'restricted') AND NOT p.is_hidden);
$$;
REVOKE ALL ON FUNCTION member_listed(uuid) FROM PUBLIC;
COMMENT ON FUNCTION member_listed(uuid) IS 'Whether the group reads may name a member to others (P-1031, TRX-807): a live account (active or restricted) with a profile that is not hidden.';

CREATE OR REPLACE FUNCTION group_invite_reachable(p_user uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT member_listed(p_user);
$$;
REVOKE ALL ON FUNCTION group_invite_reachable(uuid) FROM PUBLIC;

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
               AND (gm.user_id = p_member OR NOT is_blocked_pair(p_member, gm.user_id))
               -- P-1031 (TRX-807): as profiles_read, and the account live: no one hidden, banned,
               -- suspended, leaving or deleted is listed; the caller's own row always is.
               AND (gm.user_id = p_member OR member_listed(gm.user_id))) s
     WHERE p_after_id IS NULL OR (s.sort_rank, s.sort_at, s.user_id) > (p_after_rank, p_after_at, p_after_id)
     ORDER BY s.sort_rank, s.sort_at, s.user_id
     LIMIT least(greatest(coalesce(p_limit, 1), 1), 51);
END $$;
REVOKE ALL ON FUNCTION list_group_members(uuid, uuid, group_member_status_t, int, timestamptz, uuid, int) FROM PUBLIC;
COMMENT ON FUNCTION list_group_members(uuid, uuid, group_member_status_t, int, timestamptz, uuid, int) IS 'A group''s members for its active members; pending requests for its owner and admins (P-0550, TRX-335; TRX-037; rule 19). Members not listed (P-1031, TRX-807, migration 0302) are left out or carry no nickname.';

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
  -- P-1031 (TRX-807): a sender not listed (hidden, banned, suspended, leaving, deleted) has no
  -- nickname here, as the RLS-bound single read gives none.
  SELECT m.id, m.created_at, m.sender_id, CASE WHEN m.sender_id = p_member OR member_listed(m.sender_id) THEN p.nickname END, m.kind::text,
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
  'An active member''s page of a group''s messages, newest first by (created_at, id) (P-0561, TRX-345; rules 19, 23): no blocked sender, a deleted message without body or reactions, reactions without blocked reactors. Members not listed (P-1031, TRX-807, migration 0302) are left out or carry no nickname.';

CREATE OR REPLACE FUNCTION list_group_pinned(p_member uuid, p_group uuid)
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
  -- P-1031 (TRX-807): a sender not listed has no nickname here.
  SELECT m.id, m.created_at, m.sender_id, CASE WHEN m.sender_id = p_member OR member_listed(m.sender_id) THEN p.nickname END, m.kind::text, m.body,
         m.reply_to_id, m.meetup_id, m.is_pinned, m.deleted_at,
         group_message_reaction_summary(p_member, p_group, m.id)
    FROM group_messages m
    LEFT JOIN profiles p ON p.user_id = m.sender_id
   WHERE m.group_id = p_group AND m.is_pinned AND m.deleted_at IS NULL
     AND (m.sender_id IS NULL OR NOT is_blocked_pair(p_member, m.sender_id))
   ORDER BY m.created_at DESC, m.id DESC;
END $$;
REVOKE ALL ON FUNCTION list_group_pinned(uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION list_group_pinned(uuid, uuid) IS
  'The pinned strip of a group (P-0580, TRX-365; GAP-MOD12-38): every pinned, undeleted message newest first (a lowered limit hides none), never a blocked pair''s. Members not listed (P-1031, TRX-807, migration 0302) are left out or carry no nickname.';
