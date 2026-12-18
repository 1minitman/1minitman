-- 0149 · MOD-12-API-05 (P-0550; TRX-335; MOD-12 plan §4.1 invites and members, §4.3 rules 15, 16,
-- 19; GAP-MOD12-18, GAP-MOD12-31 to GAP-MOD12-35; api-coordinator 15 Dec 2026).
-- Phase: expand.
--
-- The invite write paths and three member reads. Each runs as its owner with the search path
-- pinned and the 0007 actor guard; the writes lock the group row first, as 0146 does, so an
-- accepted invite moves `member_count` in the same transaction and never passes the cap.
--
-- group_invite_connected(a, b): a match or a conversation between the two that did not end in a
--   block, moderation or an unmatch (rule 15; a message request not yet accepted is no tie).
-- group_invite_reachable(user): an account that is `active` or `restricted` and not deleted.
-- send_group_invites(member, group, ids[]) → one row per id, in order: the invite, or the reason
--   it was skipped (GAP-MOD12-18): `over_batch` past `groups.invite_batch_max` (read here);
--   `unavailable` for a block either way, an unreachable account, a banned member, or a member a
--   manager removed when the inviter is no manager (GAP-MOD12-33); `not_connected`;
--   `already_member` (active or pending); `declined_recently` when this invitee declined this
--   inviter's invite to this group within `groups.invite_decline_cooldown_days` (GAP-MOD12-35;
--   another inviter is unaffected); `already_invited` (a live pending invite). A pending
--   invite past `expires_at` becomes `expired` first. `expires_at` = now + `groups.invite_expiry_days`.
--   N31 to each invitee, one row per template channel. Refusals: 'not found' (P0002) for a group
--   in review (GAP-MOD12-34), removed, deleted, or whose owner is in a blocked pair with the
--   inviter, and for an invite-only group the inviter is not in; 'group paused' (55000); 'group
--   role required' (42501) for a non-member, and in an invite-only group for a plain member
--   (GAP-MOD12-32).
-- accept_group_invite(member, invite) → the membership status: the invitee only ('not found'
--   otherwise, also for a hidden group or a blocked pair with the owner); pending and not past
--   `expires_at` ('not pending', 55000); 'group paused'; 'banned'; 'badge required' (42501, the
--   same as joining: GAP-MOD12-31); a member a manager removed comes back only on a manager's
--   invite ('not pending' otherwise, GAP-MOD12-33); 'group full' (53400). The join and ask rules
--   are bypassed: the member is active (count + 1) and the invite `accepted`.
-- decline_group_invite(member, invite): the invitee only; pending and live → `declined`.
-- list_my_group_invites(member, after_created, after_id, limit): live pending invites to the
--   member in groups they can see, no blocked pair with the owner or inviter; newest first.
-- list_invite_candidates(member, q, after_nickname, after_id, limit): the people connected to the
--   member, reachable, no blocked pair; A–Z by nickname (lower case), then id.
-- list_group_members(member, group, status, after_rank, after_at, after_id, limit): for an
--   active member, the active members by role (owner, admin, member), then `joined_at`; for the
--   owner or an admin, `pending_approval` by `requested_at`. A blocked pair never appears (rule
--   19). 'group role required' for a non-member of a listed group, 'not found' otherwise.
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: EXECUTE is granted there (app_api).
--   * Functions and one config seed (GAP-MOD12-35; ON CONFLICT DO NOTHING). Safe to run a second
--     time.

-- GAP-MOD12-35 (api-coordinator, 15 Dec 2026): a coordinator-decided default, tunable by admins.
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, unit, min_value, max_value, group_key) VALUES
 ('groups.invite_decline_cooldown_days','30','int','Days after a declined group invite before the same inviter may invite the same person to the same group again',false,'GAP-MOD12-35','days',1,365,'groups')
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION group_invite_connected(p_a uuid, p_b uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM matches m
                  WHERE ((m.user_a = p_a AND m.user_b = p_b) OR (m.user_a = p_b AND m.user_b = p_a))
                    AND m.status NOT IN ('unmatched', 'blocked')
                    AND m.ended_reason IS DISTINCT FROM 'unmatch'
                    AND m.ended_reason IS DISTINCT FROM 'block'
                    AND m.ended_reason IS DISTINCT FROM 'moderation')
      OR EXISTS (SELECT 1 FROM conversations c
                  WHERE c.user_a = least(p_a, p_b) AND c.user_b = greatest(p_a, p_b)
                    AND c.state <> 'request'
                    AND (c.closed_reason IS NULL OR c.closed_reason = 'account_deleted'));
$$;
REVOKE ALL ON FUNCTION group_invite_connected(uuid, uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION group_invite_reachable(p_user uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM users u
                  WHERE u.id = p_user AND u.deleted_at IS NULL AND u.status IN ('active', 'restricted'));
$$;
REVOKE ALL ON FUNCTION group_invite_reachable(uuid) FROM PUBLIC;

-- A whole-number config value, or the fallback when the key is unset or not a number.
CREATE OR REPLACE FUNCTION group_config_int(p_key text, p_fallback int)
RETURNS int LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT coalesce((SELECT CASE WHEN jsonb_typeof(value) = 'number' THEN (value #>> '{}')::numeric::int END
                     FROM remote_config WHERE key = p_key), p_fallback);
$$;
REVOKE ALL ON FUNCTION group_config_int(text, int) FROM PUBLIC;

CREATE OR REPLACE FUNCTION send_group_invites(p_member uuid, p_group uuid, p_ids uuid[])
RETURNS TABLE (user_id uuid, invite_id uuid, reason text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  g groups%ROWTYPE;
  v_role group_role_t;
  v_batch int := greatest(group_config_int('groups.invite_batch_max', 20), 1);
  v_days int := greatest(group_config_int('groups.invite_expiry_days', 14), 1);
  v_cooldown int := greatest(group_config_int('groups.invite_decline_cooldown_days', 30), 1);
  v_id uuid; v_n int := 0; v_them group_members%ROWTYPE; v_invite uuid;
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
  SELECT gm.role INTO v_role FROM group_members gm
   WHERE gm.group_id = p_group AND gm.user_id = p_member AND gm.status = 'active';
  IF v_role IS NULL THEN
    IF g.join_rule = 'invite' THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
    END IF;
    RAISE EXCEPTION 'group role required' USING ERRCODE = '42501';
  END IF;
  IF g.status = 'paused' THEN
    RAISE EXCEPTION 'group paused' USING ERRCODE = '55000';
  END IF;
  -- GAP-MOD12-32: in an invite-only group only the owner and admins invite.
  IF g.join_rule = 'invite' AND v_role = 'member' THEN
    RAISE EXCEPTION 'group role required' USING ERRCODE = '42501';
  END IF;

  FOREACH v_id IN ARRAY coalesce(p_ids, '{}') LOOP
    v_n := v_n + 1;
    user_id := v_id; invite_id := NULL; reason := NULL;
    IF v_n > v_batch THEN
      reason := 'over_batch'; RETURN NEXT; CONTINUE;
    END IF;
    IF v_id = p_member THEN
      reason := 'not_connected'; RETURN NEXT; CONTINUE;
    END IF;
    IF is_blocked_pair(p_member, v_id) OR NOT group_invite_reachable(v_id) THEN
      reason := 'unavailable'; RETURN NEXT; CONTINUE;
    END IF;
    IF NOT group_invite_connected(p_member, v_id) THEN
      reason := 'not_connected'; RETURN NEXT; CONTINUE;
    END IF;
    SELECT * INTO v_them FROM group_members gm WHERE gm.group_id = p_group AND gm.user_id = v_id;
    IF FOUND AND v_them.status IN ('active', 'pending_approval') THEN
      reason := 'already_member'; RETURN NEXT; CONTINUE;
    END IF;
    -- GAP-MOD12-33: a member a manager removed comes back only on a manager's invite.
    IF FOUND AND (v_them.status = 'banned' OR (v_them.status = 'removed' AND v_role = 'member')) THEN
      reason := 'unavailable'; RETURN NEXT; CONTINUE;
    END IF;
    -- GAP-MOD12-35: a decline holds off the same inviter for the cooldown; others may still invite.
    IF EXISTS (SELECT 1 FROM group_invites i
                WHERE i.group_id = p_group AND i.invitee_id = v_id AND i.inviter_id = p_member
                  AND i.status = 'declined'
                  AND i.responded_at > now() - make_interval(days => v_cooldown)) THEN
      reason := 'declined_recently'; RETURN NEXT; CONTINUE;
    END IF;
    UPDATE group_invites i SET status = 'expired'
     WHERE i.group_id = p_group AND i.invitee_id = v_id AND i.status = 'pending' AND i.expires_at <= now();
    INSERT INTO group_invites (group_id, inviter_id, invitee_id, expires_at)
    VALUES (p_group, p_member, v_id, now() + make_interval(days => v_days))
    ON CONFLICT (group_id, invitee_id) WHERE status = 'pending' DO NOTHING
    RETURNING id INTO v_invite;
    IF v_invite IS NULL THEN
      reason := 'already_invited'; RETURN NEXT; CONTINUE;
    END IF;
    -- N31 "group invite received" to the invitee, one row per channel of the template.
    INSERT INTO notifications (user_id, template_code, channel, locale, params, dedupe_key)
    -- The copy's argument is `group` (packages/i18n notification-copy N31; TRX-176).
    SELECT v_id, t.code, ch, u.locale, jsonb_build_object('group', g.name, 'group_id', p_group),
           'n31:' || v_invite::text || ':' || ch::text
      FROM notification_templates t, unnest(t.channels) AS ch, users u
     WHERE t.code = 'N31' AND u.id = v_id
    ON CONFLICT DO NOTHING;
    invite_id := v_invite; RETURN NEXT;
    v_invite := NULL;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION send_group_invites(uuid, uuid, uuid[]) FROM PUBLIC;
COMMENT ON FUNCTION send_group_invites(uuid, uuid, uuid[]) IS 'An active member invites people they are connected to (P-0550, TRX-335; rule 15; GAP-MOD12-18, -32 to -34): at most groups.invite_batch_max, each invited (N31) or skipped with a reason.';

CREATE OR REPLACE FUNCTION accept_group_invite(p_member uuid, p_invite uuid)
RETURNS group_member_status_t
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_inv group_invites%ROWTYPE; v_group uuid; g groups%ROWTYPE; v_mine group_members%ROWTYPE;
        v_role member_role_t;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  SELECT i.group_id INTO v_group FROM group_invites i WHERE i.id = p_invite AND i.invitee_id = p_member;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  -- The group row first (as 0146), then the invite.
  SELECT * INTO g FROM groups WHERE id = v_group FOR UPDATE;
  SELECT * INTO v_inv FROM group_invites i WHERE i.id = p_invite FOR UPDATE;
  IF g.deleted_at IS NOT NULL OR g.status IN ('pending_review', 'removed', 'deleted')
     OR is_blocked_pair(p_member, g.owner_id) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_inv.status <> 'pending' OR v_inv.expires_at <= now() THEN
    RAISE EXCEPTION 'not pending' USING ERRCODE = '55000';
  END IF;
  IF g.status = 'paused' THEN
    RAISE EXCEPTION 'group paused' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO v_mine FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = p_member FOR UPDATE;
  IF FOUND AND v_mine.status = 'banned' THEN
    RAISE EXCEPTION 'banned' USING ERRCODE = '42501';
  END IF;
  -- GAP-MOD12-31: accepting needs what joining needs (TRX-002).
  SELECT u.role INTO v_role FROM users u WHERE u.id = p_member;
  IF v_role IS NULL OR v_role NOT IN ('ACTIVE', 'CLASSIC', 'SUPER') THEN
    RAISE EXCEPTION 'badge required' USING ERRCODE = '42501';
  END IF;
  -- GAP-MOD12-33: a member a manager removed comes back only on a manager's invite.
  IF v_mine.status IS NOT DISTINCT FROM 'removed' AND group_manager_role(v_inv.inviter_id, g.id) IS NULL THEN
    RAISE EXCEPTION 'not pending' USING ERRCODE = '55000';
  END IF;
  IF v_mine.status IS DISTINCT FROM 'active' THEN
    IF g.member_count >= group_member_cap(g.max_members) THEN
      RAISE EXCEPTION 'group full' USING ERRCODE = '53400';
    END IF;
    INSERT INTO group_members (group_id, user_id, role, status, requested_at, joined_at, left_at,
                               removed_by, removed_by_admin)
    VALUES (g.id, p_member, 'member', 'active', NULL, now(), NULL, NULL, NULL)
    ON CONFLICT (group_id, user_id) DO UPDATE SET
      role = 'member', status = 'active', requested_at = NULL, joined_at = now(), left_at = NULL,
      removed_by = NULL, removed_by_admin = NULL;
    UPDATE groups SET member_count = member_count + 1 WHERE id = g.id;
  END IF;
  UPDATE group_invites SET status = 'accepted', responded_at = now() WHERE id = p_invite;
  RETURN 'active';
END $$;
REVOKE ALL ON FUNCTION accept_group_invite(uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION accept_group_invite(uuid, uuid) IS 'The invitee accepts a live invite (P-0550, TRX-335; rules 9, 16; GAP-MOD12-31, -33): active past the join and ask rules, never past a ban, the Black Badge or the cap; the count in the same transaction.';

CREATE OR REPLACE FUNCTION decline_group_invite(p_member uuid, p_invite uuid)
RETURNS invite_status_t
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_inv group_invites%ROWTYPE;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_inv FROM group_invites i WHERE i.id = p_invite AND i.invitee_id = p_member FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_inv.status <> 'pending' OR v_inv.expires_at <= now() THEN
    RAISE EXCEPTION 'not pending' USING ERRCODE = '55000';
  END IF;
  UPDATE group_invites SET status = 'declined', responded_at = now() WHERE id = p_invite;
  RETURN 'declined';
END $$;
REVOKE ALL ON FUNCTION decline_group_invite(uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION decline_group_invite(uuid, uuid) IS 'The invitee declines a live invite (P-0550, TRX-335; rule 16).';

CREATE OR REPLACE FUNCTION list_my_group_invites(p_member uuid, p_after_created timestamptz,
                                                 p_after_id uuid, p_limit int)
RETURNS TABLE (id uuid, group_id uuid, group_name text, inviter_id uuid, invitee_id uuid,
               status invite_status_t, created_at timestamptz, responded_at timestamptz,
               expires_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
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
  RETURN QUERY
    SELECT i.id, i.group_id, g.name::text, i.inviter_id, i.invitee_id, i.status, i.created_at,
           i.responded_at, i.expires_at
      FROM group_invites i JOIN groups g ON g.id = i.group_id
     WHERE i.invitee_id = p_member AND i.status = 'pending' AND i.expires_at > now()
       AND g.deleted_at IS NULL AND g.status IN ('active', 'paused')
       AND NOT is_blocked_pair(p_member, g.owner_id) AND NOT is_blocked_pair(p_member, i.inviter_id)
       AND (p_after_created IS NULL OR (i.created_at, i.id) < (p_after_created, p_after_id))
     ORDER BY i.created_at DESC, i.id DESC
     LIMIT least(greatest(coalesce(p_limit, 1), 1), 51);
END $$;
REVOKE ALL ON FUNCTION list_my_group_invites(uuid, timestamptz, uuid, int) FROM PUBLIC;
COMMENT ON FUNCTION list_my_group_invites(uuid, timestamptz, uuid, int) IS 'The member''s live pending group invites, newest first (P-0550, TRX-335; TRX-037; rule 19).';

CREATE OR REPLACE FUNCTION list_invite_candidates(p_member uuid, p_q text, p_after_nickname text,
                                                  p_after_id uuid, p_limit int)
RETURNS TABLE (user_id uuid, nickname text, sort_key text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
DECLARE v_like text := CASE WHEN p_q IS NULL THEN NULL
                            ELSE '%' || replace(replace(replace(lower(p_q), '\', '\\'), '%', '\%'), '_', '\_') || '%' END;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    WITH people AS (
      SELECT CASE WHEN m.user_a = p_member THEN m.user_b ELSE m.user_a END AS other
        FROM matches m WHERE m.user_a = p_member OR m.user_b = p_member
      UNION
      SELECT CASE WHEN c.user_a = p_member THEN c.user_b ELSE c.user_a END
        FROM conversations c WHERE c.user_a = p_member OR c.user_b = p_member
    )
    SELECT p.other, pr.nickname::text, lower(pr.nickname)::text
      FROM people p JOIN profiles pr ON pr.user_id = p.other
     WHERE p.other <> p_member
       AND group_invite_reachable(p.other) AND NOT is_blocked_pair(p_member, p.other)
       AND group_invite_connected(p_member, p.other)
       AND (v_like IS NULL OR lower(pr.nickname) LIKE v_like)
       AND (p_after_nickname IS NULL OR (lower(pr.nickname), p.other) > (p_after_nickname, p_after_id))
     ORDER BY lower(pr.nickname), p.other
     LIMIT least(greatest(coalesce(p_limit, 1), 1), 51);
END $$;
REVOKE ALL ON FUNCTION list_invite_candidates(uuid, text, text, uuid, int) FROM PUBLIC;
COMMENT ON FUNCTION list_invite_candidates(uuid, text, text, uuid, int) IS 'People the member is connected to and may invite, A–Z (P-0550, TRX-335; TRX-037; rule 15; blocks excluded).';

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
    IF g.status IN ('active', 'paused') AND g.join_rule <> 'invite' THEN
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
REVOKE ALL ON FUNCTION list_group_members(uuid, uuid, group_member_status_t, int, timestamptz, uuid, int) FROM PUBLIC;
COMMENT ON FUNCTION list_group_members(uuid, uuid, group_member_status_t, int, timestamptz, uuid, int) IS 'A group''s members for its active members; pending requests for its owner and admins (P-0550, TRX-335; TRX-037; rule 19).';
