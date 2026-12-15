-- 0146 · MOD-12-API-04 (P-0547; TRX-332; MOD-12 plan §4.1 join / leave / approve / remove,
-- §4.3 rules 8, 9, 17, 19; GAP-MOD12-27 to GAP-MOD12-29; api-coordinator 15 Dec 2026).
-- Phase: expand.
--
-- The membership write paths (0135 gives the member no insert or delete on group_members and no
-- update but their own mute and read position). Each runs as its owner with the search path
-- pinned and the 0007 actor guard, and locks the group row first, so `member_count` moves in the
-- same transaction as the membership and two joins racing for the last place make one member.
--
-- join_group(member, group) → the caller's membership status:
--   404-coded 'not found' (P0002)  a group not listed nor the member's own (pending_review,
--                                  removed, deleted) or whose owner is in a blocked pair with the
--                                  member (rule 19: the same answer as the read, so not probeable)
--   'group paused' (55000)          paused
--   'badge required' (42501)        the member's role is not ACTIVE, CLASSIC or SUPER (TRX-002)
--   'invite only' (42501)           join rule `invite` (the invite path is MOD-12-API-05)
--   'banned' (42501)                their membership is `banned` (staff)
--   'group full' (53400)            a public join at the cap: the lesser of the group's
--                                   `max_members` and `groups.max_members` (read here)
--   An active or pending membership answers itself. `public` joins active (count + 1); `ask`, and a
--   member a manager removed (GAP-MOD12-28: they wait for the managers again), wait as
--   `pending_approval`. A member who left on their own rejoins by the rule.
-- leave_group(member, group): the owner is refused ('owner cannot leave', 55000; transfer is
--   MOD-12-API-08); active → `left` with `left_at` (count − 1); pending → withdrawn (`left`).
--   Safe to repeat.
-- decide_join_request(manager, group, user, approve): the caller is the group's active owner or
--   admin ('group role required', 42501); the user's request must be pending ('not pending',
--   55000; no row: 'not found', P0002). Approve → active (count + 1, 'group full' at the cap;
--   a blocked pair with the manager: 'not found', P0002) and N32 to the member (one row per template channel). Decline →
--   `removed`, `removed_by`, `left_at` (GAP-MOD12-27: they may ask again).
-- remove_member(manager, group, user): the same manager check; only the owner removes an admin
--   (GAP-MOD12-29); the owner is never removed ('owner cannot leave', 55000); a blocked pair
--   does not shield the member. Active →
--   `removed`, `removed_by`, `left_at` (count − 1); their open RSVPs (invited, going, maybe,
--   pending approval, waitlist) on the group's events not yet started become `cancelled`.
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: EXECUTE is granted there (app_api).
--   * Functions only. Safe to run a second time.

-- The cap of a public join: the group's own maximum and the configured one, the lesser.
CREATE OR REPLACE FUNCTION group_member_cap(p_group_max smallint)
RETURNS int LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT least(p_group_max::int,
               coalesce((SELECT CASE WHEN jsonb_typeof(value) = 'number' THEN (value #>> '{}')::numeric::int END
                           FROM remote_config WHERE key = 'groups.max_members'), p_group_max::int));
$$;
REVOKE ALL ON FUNCTION group_member_cap(smallint) FROM PUBLIC;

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
REVOKE ALL ON FUNCTION join_group(uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION join_group(uuid, uuid) IS 'The calling member joins a group (P-0547, TRX-332; rules 8, 9, 19): public at once under the cap, ask (or after a manager removed them) as a request; the count in the same transaction.';

CREATE OR REPLACE FUNCTION leave_group(p_member uuid, p_group uuid)
RETURNS group_member_status_t
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_mine group_members%ROWTYPE;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM groups WHERE id = p_group FOR UPDATE;
  SELECT * INTO v_mine FROM group_members WHERE group_id = p_group AND user_id = p_member FOR UPDATE;
  IF NOT FOUND OR v_mine.status NOT IN ('active', 'pending_approval') THEN
    RETURN v_mine.status;  -- nothing to leave: safe to repeat
  END IF;
  IF v_mine.role = 'owner' THEN
    RAISE EXCEPTION 'owner cannot leave' USING ERRCODE = '55000';
  END IF;
  UPDATE group_members SET status = 'left', left_at = now()
   WHERE group_id = p_group AND user_id = p_member;
  IF v_mine.status = 'active' THEN
    UPDATE groups SET member_count = member_count - 1 WHERE id = p_group;
  END IF;
  RETURN 'left';
END $$;
REVOKE ALL ON FUNCTION leave_group(uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION leave_group(uuid, uuid) IS 'The calling member leaves a group or withdraws a request (P-0547, TRX-332; rule 17); the owner cannot; the count in the same transaction.';

-- The caller's role in the group when they manage it (owner or admin, active); NULL otherwise.
CREATE OR REPLACE FUNCTION group_manager_role(p_manager uuid, p_group uuid)
RETURNS group_role_t LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT gm.role FROM group_members gm
   WHERE gm.group_id = p_group AND gm.user_id = p_manager AND gm.status = 'active'
     AND gm.role IN ('owner', 'admin');
$$;
REVOKE ALL ON FUNCTION group_manager_role(uuid, uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION decide_join_request(p_manager uuid, p_group uuid, p_user uuid,
                                               p_approve boolean)
RETURNS group_member_status_t
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE g groups%ROWTYPE; v_them group_members%ROWTYPE;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_manager IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO g FROM groups WHERE id = p_group FOR UPDATE;
  IF NOT FOUND OR group_manager_role(p_manager, p_group) IS NULL THEN
    RAISE EXCEPTION 'group role required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_them FROM group_members WHERE group_id = p_group AND user_id = p_user FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_them.status <> 'pending_approval' THEN
    RAISE EXCEPTION 'not pending' USING ERRCODE = '55000';
  END IF;
  IF NOT p_approve THEN
    -- GAP-MOD12-27: a declined request is `removed`; the member may ask again.
    UPDATE group_members SET status = 'removed', removed_by = p_manager, left_at = now()
     WHERE group_id = p_group AND user_id = p_user;
    RETURN 'removed';
  END IF;
  -- Only approval is refused across a blocked pair: a block never shields from a decline.
  IF is_blocked_pair(p_manager, p_user) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF g.member_count >= group_member_cap(g.max_members) THEN
    RAISE EXCEPTION 'group full' USING ERRCODE = '53400';
  END IF;
  UPDATE group_members SET status = 'active', joined_at = now(), removed_by = NULL, left_at = NULL
   WHERE group_id = p_group AND user_id = p_user;
  UPDATE groups SET member_count = member_count + 1 WHERE id = p_group;
  -- N32 "join request approved" to the member, one row per channel of the template.
  INSERT INTO notifications (user_id, template_code, channel, locale, params, dedupe_key)
  -- The copy's argument is `group` (packages/i18n notification-copy N32; TRX-176); group_id for the link.
  SELECT p_user, t.code, ch, u.locale, jsonb_build_object('group', g.name, 'group_id', p_group),
         'n32:' || p_group::text || ':' || (extract(epoch FROM v_them.requested_at) * 1000000)::bigint || ':' || ch::text
    FROM notification_templates t, unnest(t.channels) AS ch, users u
   WHERE t.code = 'N32' AND u.id = p_user
  ON CONFLICT DO NOTHING;
  RETURN 'active';
END $$;
REVOKE ALL ON FUNCTION decide_join_request(uuid, uuid, uuid, boolean) FROM PUBLIC;
COMMENT ON FUNCTION decide_join_request(uuid, uuid, uuid, boolean) IS 'An active owner or admin approves (active, count + 1, N32) or declines (removed, may ask again) a pending join request (P-0547, TRX-332; rules 8, 9; GAP-MOD12-27).';

CREATE OR REPLACE FUNCTION remove_member(p_manager uuid, p_group uuid, p_user uuid)
RETURNS group_member_status_t
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_by group_role_t; v_them group_members%ROWTYPE;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_manager IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM groups WHERE id = p_group FOR UPDATE;
  v_by := group_manager_role(p_manager, p_group);
  IF v_by IS NULL THEN
    RAISE EXCEPTION 'group role required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_them FROM group_members WHERE group_id = p_group AND user_id = p_user FOR UPDATE;
  -- A block never shields a member from removal (reviewer-agent, 15 Dec 2026).
  IF NOT FOUND OR v_them.status <> 'active' THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_them.role = 'owner' THEN
    RAISE EXCEPTION 'owner cannot leave' USING ERRCODE = '55000';
  END IF;
  -- GAP-MOD12-29: only the owner removes an admin.
  IF v_them.role = 'admin' AND v_by <> 'owner' THEN
    RAISE EXCEPTION 'group role required' USING ERRCODE = '42501';
  END IF;
  UPDATE group_members SET status = 'removed', removed_by = p_manager, left_at = now()
   WHERE group_id = p_group AND user_id = p_user;
  UPDATE groups SET member_count = member_count - 1 WHERE id = p_group;
  -- Their open RSVPs on this group's upcoming events end with them (api-coordinator, 15 Dec 2026).
  UPDATE meetup_rsvps r SET status = 'cancelled', responded_at = now()
    FROM meetups m
   WHERE r.meetup_id = m.id AND m.group_id = p_group AND r.user_id = p_user
     AND m.starts_at > now()
     AND r.status IN ('invited', 'going', 'maybe', 'pending_approval', 'waitlist');
  RETURN 'removed';
END $$;
REVOKE ALL ON FUNCTION remove_member(uuid, uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION remove_member(uuid, uuid, uuid) IS 'An active owner or admin removes an active member (P-0547, TRX-332; rule 17; GAP-MOD12-29: only the owner removes an admin; never the owner); the count and their open RSVPs on the group''s upcoming events in the same transaction.';
