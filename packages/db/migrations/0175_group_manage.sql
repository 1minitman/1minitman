-- 0175 · MOD-12-API-08 (P-0580; TRX-365; MOD-12 plan rules 17, 18, 19, GAP-MOD12-05, GAP-MOD12-38;
-- GAP-MOD12-45 onward; api-coordinator 15 Dec 2026).
-- Phase: expand.
--
-- The owner and admin controls, each a definer with the search path pinned and the 0007 actor
-- guard, EXECUTE to app_api only (roles.sql). Members write nothing on groups or another member's
-- row (0135), hence definers.
--
-- 1. Seed groups.pinned_max (int, 3, admin-tunable 1–20, public; GAP-MOD12-45).
-- 2. update_group(owner, group, expected_version, changes jsonb) → the new version. Owner only.
--    The version is updated_at in microseconds since the epoch (the API's ETag); another one is
--    'stale' (40001, 412). Keys present in changes are set (a null description or icon clears it):
--    name, description, topic, icon_key, join_rule, post_rule, rules (replaces the owner rules,
--    at most 5) and status, which moves between active and paused only ('illegal state' 55000
--    otherwise, and from a group in review). Rule 18: a new name sends the group back to review
--    (pending_review) and clears review_note_key and rename_requested_at (api-coordinator,
--    15 Dec 2026); approval returns it to active. The name's contact CHECK stays the backstop.
-- 3. delete_group(owner, group) → whether it was deleted now: status deleted and deleted_at, once.
-- 4. set_group_member_role(owner, group, member, role) → the role: admin or member, for an active
--    member who is not the owner and not in a blocked pair with them ('not found', rule 19).
-- 5. transfer_group(owner, group, member): to an active admin not in a blocked pair with the owner
--    (A18; api-coordinator, 15 Dec 2026); the owner becomes an admin and groups.owner_id moves, the
--    old owner demoted first so uq_group_one_owner never sees two.
-- 6. set_group_message_pinned(actor, group, message, pinned) → whether it changed: the owner or an
--    admin, or the creator of the meet-up a system card shows (0171's rule); an undeleted message
--    the actor can see; at most groups.pinned_max pinned ('pin limit' 55000).
-- 7. list_group_pinned(member, group): the pinned strip (GAP-MOD12-38), newest first, never a
--    blocked pair's message. Every pinned message is listed, so a lowered groups.pinned_max never
--    hides a pin the managers must see to unpin (reviewer-agent, 16 Dec 2026).
-- 8. group_update_audience(actor, group) → each active member not in a blocked pair with the actor,
--    with their own membership: the group.updated frame (TRX-034) carries the receiver's own row.
--    Server-internal, as group_message_audience(): no route returns it.
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: EXECUTE is granted there (app_api).
--   * Every statement is safe to run a second time.

-- ---------------------------------------------------------------------------------------------
-- 1. groups.pinned_max
-- ---------------------------------------------------------------------------------------------
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, unit, min_value, max_value, group_key) VALUES
 ('groups.pinned_max','3','int','How many messages a group may have pinned at once (the pinned strip)',true,'GAP-MOD12-45','messages',1,20,'groups')
ON CONFLICT (key) DO NOTHING;

-- ---------------------------------------------------------------------------------------------
-- Helper (no app role may call it): the group for an owner's or manager's change.
-- ---------------------------------------------------------------------------------------------
-- Locks the group FOR UPDATE and answers the caller's active role; a group removed, deleted or
-- unknown, or an invite-only group the caller is outside, is 'not found'; otherwise no active
-- membership is 'group role required'.
CREATE OR REPLACE FUNCTION group_manage_room(p_member uuid, p_group uuid)
RETURNS group_role_t
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE g groups; v_role group_role_t;
BEGIN
  SELECT * INTO g FROM groups WHERE id = p_group FOR UPDATE;
  IF NOT FOUND OR g.deleted_at IS NOT NULL OR g.status IN ('removed', 'deleted') THEN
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
REVOKE ALL ON FUNCTION group_manage_room(uuid, uuid) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 2. update_group()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION update_group(p_owner uuid, p_group uuid, p_expected text, p_changes jsonb)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE g groups; v_status group_status_t; v_renamed boolean;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_owner IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  IF group_manage_room(p_owner, p_group) <> 'owner' THEN
    RAISE EXCEPTION 'group role required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO g FROM groups WHERE id = p_group;
  IF ((extract(epoch FROM g.updated_at) * 1000000)::bigint)::text IS DISTINCT FROM p_expected THEN
    RAISE EXCEPTION 'stale' USING ERRCODE = '40001';
  END IF;
  IF p_changes ? 'status' THEN
    v_status := (p_changes->>'status')::group_status_t;
    IF v_status NOT IN ('active', 'paused')
       OR (g.status NOT IN ('active', 'paused') AND v_status IS DISTINCT FROM g.status) THEN
      RAISE EXCEPTION 'illegal state' USING ERRCODE = '55000';
    END IF;
  END IF;
  IF p_changes ? 'rules' AND jsonb_array_length(p_changes->'rules') > 5 THEN
    RAISE EXCEPTION 'too many rules' USING ERRCODE = '22023';
  END IF;
  v_renamed := p_changes ? 'name' AND (p_changes->>'name') IS DISTINCT FROM g.name;
  UPDATE groups x SET
    name        = CASE WHEN p_changes ? 'name' THEN p_changes->>'name' ELSE x.name END,
    description = CASE WHEN p_changes ? 'description' THEN p_changes->>'description' ELSE x.description END,
    topic       = CASE WHEN p_changes ? 'topic' THEN p_changes->>'topic' ELSE x.topic END,
    icon_key    = CASE WHEN p_changes ? 'icon_key' THEN p_changes->>'icon_key' ELSE x.icon_key END,
    join_rule   = CASE WHEN p_changes ? 'join_rule' THEN (p_changes->>'join_rule')::group_join_rule_t ELSE x.join_rule END,
    post_rule   = CASE WHEN p_changes ? 'post_rule' THEN (p_changes->>'post_rule')::group_post_rule_t ELSE x.post_rule END,
    -- Rule 18: a new name goes back to review, the old review note cleared.
    status      = CASE WHEN v_renamed THEN 'pending_review'
                       WHEN p_changes ? 'status' THEN v_status ELSE x.status END,
    review_note_key     = CASE WHEN v_renamed THEN NULL ELSE x.review_note_key END,
    rename_requested_at = CASE WHEN v_renamed THEN NULL ELSE x.rename_requested_at END
   WHERE x.id = p_group
  RETURNING * INTO g;
  IF p_changes ? 'rules' THEN
    DELETE FROM group_rules WHERE group_id = p_group;
    INSERT INTO group_rules (group_id, position, text)
    SELECT p_group, r.position::smallint, r.text
      FROM jsonb_array_elements_text(p_changes->'rules') WITH ORDINALITY AS r(text, position);
  END IF;
  -- The version as the row stands now, after every write above.
  SELECT * INTO g FROM groups WHERE id = p_group;
  RETURN ((extract(epoch FROM g.updated_at) * 1000000)::bigint)::text;
END $$;
REVOKE ALL ON FUNCTION update_group(uuid, uuid, text, jsonb) FROM PUBLIC;
COMMENT ON FUNCTION update_group(uuid, uuid, text, jsonb) IS
  'The owner edits a group (P-0580, TRX-365; rule 18): If-Match on updated_at in microseconds; status active/paused only; a new name returns the group to review and clears the review note.';

-- ---------------------------------------------------------------------------------------------
-- 3. delete_group()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION delete_group(p_owner uuid, p_group uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE g groups;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_owner IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO g FROM groups WHERE id = p_group FOR UPDATE;
  IF NOT FOUND OR g.status = 'removed'
     OR NOT EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = p_group
                     AND gm.user_id = p_owner AND gm.status = 'active') THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF g.owner_id IS DISTINCT FROM p_owner THEN
    RAISE EXCEPTION 'group role required' USING ERRCODE = '42501';
  END IF;
  IF g.status = 'deleted' THEN
    RETURN false;
  END IF;
  UPDATE groups SET status = 'deleted', deleted_at = now() WHERE id = p_group;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION delete_group(uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION delete_group(uuid, uuid) IS
  'The owner deletes a group (P-0580, TRX-365; rule 18): status deleted and deleted_at, once; a repeat answers false.';

-- ---------------------------------------------------------------------------------------------
-- 4. set_group_member_role()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION set_group_member_role(p_owner uuid, p_group uuid, p_user uuid,
                                                 p_role group_role_t)
RETURNS group_role_t
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_them group_members%ROWTYPE;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_owner IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  IF group_manage_room(p_owner, p_group) <> 'owner' THEN
    RAISE EXCEPTION 'group role required' USING ERRCODE = '42501';
  END IF;
  IF p_role NOT IN ('admin', 'member') THEN
    RAISE EXCEPTION 'illegal state' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO v_them FROM group_members gm
   WHERE gm.group_id = p_group AND gm.user_id = p_user AND gm.status = 'active' FOR UPDATE;
  IF NOT FOUND OR is_blocked_pair(p_owner, p_user) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_them.role = 'owner' THEN
    RAISE EXCEPTION 'illegal state' USING ERRCODE = '55000';
  END IF;
  UPDATE group_members SET role = p_role WHERE group_id = p_group AND user_id = p_user;
  RETURN p_role;
END $$;
REVOKE ALL ON FUNCTION set_group_member_role(uuid, uuid, uuid, group_role_t) FROM PUBLIC;
COMMENT ON FUNCTION set_group_member_role(uuid, uuid, uuid, group_role_t) IS
  'The owner makes an active member an admin or a member again (P-0580, TRX-365; GAP-MOD12-05); never the owner; a blocked pair is not found (rule 19).';

-- ---------------------------------------------------------------------------------------------
-- 5. transfer_group()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION transfer_group(p_owner uuid, p_group uuid, p_user uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_them group_members%ROWTYPE;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_owner IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  IF group_manage_room(p_owner, p_group) <> 'owner' THEN
    RAISE EXCEPTION 'group role required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_them FROM group_members gm
   WHERE gm.group_id = p_group AND gm.user_id = p_user AND gm.status = 'active' FOR UPDATE;
  IF NOT FOUND OR is_blocked_pair(p_owner, p_user) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  -- A18: to an existing admin only (api-coordinator, 15 Dec 2026); never to oneself.
  IF v_them.role <> 'admin' THEN
    RAISE EXCEPTION 'illegal state' USING ERRCODE = '55000';
  END IF;
  -- The old owner first, so uq_group_one_owner never sees two owners.
  UPDATE group_members SET role = 'admin' WHERE group_id = p_group AND user_id = p_owner;
  UPDATE group_members SET role = 'owner' WHERE group_id = p_group AND user_id = p_user;
  UPDATE groups SET owner_id = p_user WHERE id = p_group;
END $$;
REVOKE ALL ON FUNCTION transfer_group(uuid, uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION transfer_group(uuid, uuid, uuid) IS
  'The owner hands the group to an active admin not in a blocked pair with them (P-0580, TRX-365; GAP-MOD12-05, A18); the old owner becomes an admin.';

-- ---------------------------------------------------------------------------------------------
-- 6. set_group_message_pinned()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION set_group_message_pinned(p_actor uuid, p_group uuid, p_message uuid,
                                                    p_pinned boolean)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_role group_role_t; m group_messages%ROWTYPE; v_max int; v_count int;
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
  -- One pin change per group at a time, so the limit holds under concurrent pins.
  PERFORM pg_advisory_xact_lock(hashtextextended('group_pins:' || p_group::text, 0));
  SELECT * INTO m FROM group_messages x
   WHERE x.group_id = p_group AND x.id = p_message AND x.deleted_at IS NULL
     AND (x.sender_id IS NULL OR NOT is_blocked_pair(p_actor, x.sender_id))
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  -- The owner or an admin; or, for a meet-up card, its creator (0171's rule).
  IF v_role = 'member' AND NOT (m.kind = 'system' AND EXISTS (
       SELECT 1 FROM meetups mt WHERE mt.id = m.meetup_id AND mt.created_by = p_actor)) THEN
    RAISE EXCEPTION 'group role required' USING ERRCODE = '42501';
  END IF;
  IF m.is_pinned = coalesce(p_pinned, false) THEN
    RETURN false;
  END IF;
  IF p_pinned THEN
    v_max := greatest(group_config_int('groups.pinned_max', 3), 1);
    SELECT count(*)::int INTO v_count FROM group_messages x
     WHERE x.group_id = p_group AND x.is_pinned AND x.deleted_at IS NULL;
    IF v_count >= v_max THEN
      RAISE EXCEPTION 'pin limit' USING ERRCODE = '55000';
    END IF;
  END IF;
  UPDATE group_messages x SET is_pinned = p_pinned
   WHERE x.group_id = p_group AND x.id = m.id AND x.created_at = m.created_at;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION set_group_message_pinned(uuid, uuid, uuid, boolean) FROM PUBLIC;
COMMENT ON FUNCTION set_group_message_pinned(uuid, uuid, uuid, boolean) IS
  'The owner or an admin (or a meet-up card''s creator) pins or unpins an undeleted group message (P-0580, TRX-365; GAP-MOD12-38); at most groups.pinned_max pinned.';

-- ---------------------------------------------------------------------------------------------
-- 7. list_group_pinned()
-- ---------------------------------------------------------------------------------------------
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
  SELECT m.id, m.created_at, m.sender_id, p.nickname, m.kind::text, m.body,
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
  'The pinned strip of a group (P-0580, TRX-365; GAP-MOD12-38): every pinned, undeleted message newest first (a lowered limit hides none), never a blocked pair''s.';

-- ---------------------------------------------------------------------------------------------
-- 8. group_update_audience()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION group_update_audience(p_actor uuid, p_group uuid)
RETURNS TABLE (user_id uuid, status text, role text, muted boolean, unread_count int,
               last_read_at timestamptz, joined_at timestamptz, requested_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_actor IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  -- The actor is an active member (the group may be deleted already: its members still hear it).
  IF NOT EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = p_group
                  AND gm.user_id = p_actor AND gm.status = 'active') THEN
    RAISE EXCEPTION 'group role required' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT gm.user_id, gm.status::text, gm.role::text, gm.muted, gm.unread_count, gm.last_read_at,
         gm.joined_at, gm.requested_at
    FROM group_members gm
   WHERE gm.group_id = p_group AND gm.status = 'active'
     AND (gm.user_id = p_actor OR NOT is_blocked_pair(p_actor, gm.user_id));
END $$;
REVOKE ALL ON FUNCTION group_update_audience(uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION group_update_audience(uuid, uuid) IS
  'Who a group.updated frame goes to, each with their own membership (P-0580, TRX-365; TRX-034): the active members not in a blocked pair with the acting member. Server-internal.';
