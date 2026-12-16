-- 0137 · MOD-12-API-02 (P-0534; TRX-321; GAP-MOD12-24; MOD-12 plan §4.1 `GET /v1/groups`, §4.3
-- rules 6, 8, 19, 23, §8.1 "EXPLAIN uses the discover indexes"; api-coordinator 15 Dec 2026).
-- Phase: expand.
--
-- list_groups(member, mode, topic, q, after_key, after_id, limit): one page of `GET /v1/groups`.
-- Why a definer (GAP-MOD12-24): under 0135's row security PostgreSQL applies the caller's own
-- conditions only after the policy conditions unless their functions are leakproof. The full-text
-- match (`@@`) is not, so the GIN index `idx_groups_search` could never serve a search, and the
-- planner would not take the GiST order of `idx_groups_discover` for `near`. Run as its owner, each
-- mode reads its 0001 index.
--
-- It returns only rows 0135 already lets the member read, and nothing more of them:
--   browse, topic, search, near  listed groups: active, undeleted, not invite-only (rules 6, 8),
--                                 never one whose owner is in a blocked pair with the member (rule 19)
--   mine                         groups the member holds an active membership in (any status but
--                                 removed or deleted), never one with a blocked owner
-- with the member's own membership row only. A change to group visibility must change both 0135's
-- policies and this function; `groups-store.integration.test.ts` checks every row it returns is
-- readable under 0135 (the parity test).
--
-- Modes and indexes (0001):
--   browse  the member's `profiles.city_id`, member_count DESC, id DESC   idx_groups_city
--           (no city: every city)
--   topic   the city and the topic                                        idx_groups_topic
--   search  `search_tsv @@ websearch_to_tsquery('simple', q)`, any city   idx_groups_search
--   near    nearest the member's `profiles.location`, then id             idx_groups_discover
--           (distinct distances by KNN, each one's groups by id)
--   mine    the member's active memberships, newest first                 idx_group_members_user
-- The city and the location are read here from the member's own profile, never taken from the
-- caller. The keyset position is (sort key, id), strictly after the one given. The page size is
-- capped here at 51, whatever the caller asks (the API asks 21).
--
-- Guard (0007): a member context, and p_member must be that member (42501 otherwise). EXECUTE to
-- app_api only (roles.sql).
--
-- Run notes
--   * Functions only. Safe to run a second time.
--   * Down: DROP FUNCTION list_groups(uuid, text, text, text, text, uuid, int).

CREATE OR REPLACE FUNCTION list_groups(p_member uuid, p_mode text, p_topic text, p_q text,
                                       p_after_key text, p_after_id uuid, p_limit int)
RETURNS TABLE (
  id uuid, owner_id uuid, name text, description text, topic text, icon_key text,
  join_rule group_join_rule_t, post_rule group_post_rule_t, status group_status_t,
  member_count int, max_members int, city_id int, slug text, distance_m float8, sort_key text,
  my_status group_member_status_t, my_role group_role_t, my_muted boolean, my_unread int,
  my_last_read_at timestamptz, my_joined_at timestamptz, my_requested_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  -- Planned for each call's own values (a cached generic plan cannot see a search's selectivity).
  SET plan_cache_mode = force_custom_plan AS $$
DECLARE
  v_limit int := least(greatest(coalesce(p_limit, 1), 1), 51);
  v_city int;
  v_here geography;
  v_key_int int;
  v_key_time timestamptz;
  v_dist float8;
  v_after uuid;
  v_left int;
  v_got int;
BEGIN
  IF app_current_user_id() IS NULL THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  IF p_member IS DISTINCT FROM app_current_user_id() THEN
    RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
  END IF;
  IF p_mode NOT IN ('browse', 'topic', 'search', 'near', 'mine') THEN
    RAISE EXCEPTION 'unknown mode %', p_mode USING ERRCODE = '22023';
  END IF;
  IF (p_after_key IS NULL) <> (p_after_id IS NULL) THEN
    RAISE EXCEPTION 'a position needs both its key and its id' USING ERRCODE = '22023';
  END IF;

  IF p_mode = 'mine' THEN
    v_key_time := CASE WHEN p_after_key IS NULL THEN NULL
                       ELSE timestamptz 'epoch' + (p_after_key::bigint / 1000000) * interval '1 second'
                            + (p_after_key::bigint % 1000000) * interval '1 microsecond' END;
    RETURN QUERY
      SELECT g.id, g.owner_id, g.name, g.description, g.topic, g.icon_key, g.join_rule,
             g.post_rule, g.status, g.member_count, g.max_members::int, g.city_id, g.slug,
             NULL::float8,
             ((extract(epoch FROM gm.joined_at) * 1000000)::bigint)::text,
             gm.status, gm.role, gm.muted, gm.unread_count, gm.last_read_at, gm.joined_at,
             gm.requested_at
        FROM group_members gm JOIN groups g ON g.id = gm.group_id
       WHERE gm.user_id = p_member AND gm.status = 'active'
         AND g.status IN ('pending_review', 'active', 'paused') AND g.deleted_at IS NULL
         AND NOT is_blocked_pair(p_member, g.owner_id)
         AND (v_key_time IS NULL OR (gm.joined_at, g.id) < (v_key_time, p_after_id))
       ORDER BY gm.joined_at DESC, g.id DESC
       LIMIT v_limit;
    RETURN;
  END IF;

  IF p_mode = 'near' THEN
    SELECT p.location INTO v_here FROM profiles p WHERE p.user_id = p_member;
    IF v_here IS NULL THEN
      RETURN;
    END IF;
    -- Exact (distance, id) order on the GiST index: the KNN order serves only an ORDER BY on the
    -- distance alone, so the page walks distinct distances. Each step takes the next distance by
    -- KNN (LIMIT 1), then that distance's groups by id through the index (ST_DWithin), so equal
    -- distances neither skip nor repeat across pages (coordinator, 15 Dec 2026).
    v_dist := p_after_key::float8;
    v_after := p_after_id;
    v_left := v_limit;
    LOOP
      IF v_dist IS NULL OR v_after IS NULL THEN
        SELECT (g.location <-> v_here) INTO v_dist
          FROM groups g
         WHERE g.status = 'active' AND g.join_rule <> 'invite' AND g.deleted_at IS NULL
           AND g.location IS NOT NULL AND (p_topic IS NULL OR g.topic = p_topic)
           AND (v_dist IS NULL OR (g.location <-> v_here) > v_dist)
           AND NOT is_blocked_pair(p_member, g.owner_id)
         ORDER BY g.location <-> v_here
         LIMIT 1;
        EXIT WHEN NOT FOUND;
        v_after := NULL;
      END IF;
      RETURN QUERY
        SELECT g.id, g.owner_id, g.name, g.description, g.topic, g.icon_key, g.join_rule,
               g.post_rule, g.status, g.member_count, g.max_members::int, g.city_id, g.slug,
               (g.location <-> v_here), (g.location <-> v_here)::text,
               gm.status, gm.role, gm.muted, gm.unread_count, gm.last_read_at, gm.joined_at,
               gm.requested_at
          FROM groups g
          LEFT JOIN group_members gm ON gm.group_id = g.id AND gm.user_id = p_member
         WHERE g.status = 'active' AND g.join_rule <> 'invite' AND g.deleted_at IS NULL
           AND ST_DWithin(g.location, v_here, v_dist + 1, false)
           AND (g.location <-> v_here) = v_dist
           AND (p_topic IS NULL OR g.topic = p_topic)
           AND (v_after IS NULL OR g.id > v_after)
           AND NOT is_blocked_pair(p_member, g.owner_id)
         ORDER BY g.id
         LIMIT v_left;
      GET DIAGNOSTICS v_got = ROW_COUNT;
      v_left := v_left - v_got;
      EXIT WHEN v_left <= 0;
      -- This distance is done: on to the next one.
      v_after := NULL;
    END LOOP;
    RETURN;
  END IF;

  v_key_int := p_after_key::int;
  IF p_mode = 'search' THEN
    RETURN QUERY
      SELECT g.id, g.owner_id, g.name, g.description, g.topic, g.icon_key, g.join_rule,
             g.post_rule, g.status, g.member_count, g.max_members::int, g.city_id, g.slug,
             NULL::float8, g.member_count::text,
             gm.status, gm.role, gm.muted, gm.unread_count, gm.last_read_at, gm.joined_at,
             gm.requested_at
        FROM groups g
        LEFT JOIN group_members gm ON gm.group_id = g.id AND gm.user_id = p_member
       WHERE g.search_tsv @@ websearch_to_tsquery('simple', coalesce(p_q, ''))
         AND g.status = 'active' AND g.join_rule <> 'invite' AND g.deleted_at IS NULL
         AND (p_topic IS NULL OR g.topic = p_topic)
         AND NOT is_blocked_pair(p_member, g.owner_id)
         AND (v_key_int IS NULL OR (g.member_count, g.id) < (v_key_int, p_after_id))
       ORDER BY g.member_count DESC, g.id DESC
       LIMIT v_limit;
    RETURN;
  END IF;

  -- browse and topic: the member's own city; none, every city. One statement per case, so each
  -- keeps its index under a cached generic plan.
  SELECT p.city_id INTO v_city FROM profiles p WHERE p.user_id = p_member;
  IF p_mode = 'browse' AND v_city IS NOT NULL THEN
    RETURN QUERY
      SELECT g.id, g.owner_id, g.name, g.description, g.topic, g.icon_key, g.join_rule,
             g.post_rule, g.status, g.member_count, g.max_members::int, g.city_id, g.slug,
             NULL::float8, g.member_count::text,
             gm.status, gm.role, gm.muted, gm.unread_count, gm.last_read_at, gm.joined_at,
             gm.requested_at
        FROM groups g
        LEFT JOIN group_members gm ON gm.group_id = g.id AND gm.user_id = p_member
       WHERE g.status = 'active' AND g.join_rule <> 'invite' AND g.deleted_at IS NULL
         AND g.city_id = v_city
         AND NOT is_blocked_pair(p_member, g.owner_id)
         AND (v_key_int IS NULL OR (g.member_count, g.id) < (v_key_int, p_after_id))
       ORDER BY g.member_count DESC, g.id DESC
       LIMIT v_limit;
  ELSIF p_mode = 'browse' THEN
    RETURN QUERY
      SELECT g.id, g.owner_id, g.name, g.description, g.topic, g.icon_key, g.join_rule,
             g.post_rule, g.status, g.member_count, g.max_members::int, g.city_id, g.slug,
             NULL::float8, g.member_count::text,
             gm.status, gm.role, gm.muted, gm.unread_count, gm.last_read_at, gm.joined_at,
             gm.requested_at
        FROM groups g
        LEFT JOIN group_members gm ON gm.group_id = g.id AND gm.user_id = p_member
       WHERE g.status = 'active' AND g.join_rule <> 'invite' AND g.deleted_at IS NULL
         AND NOT is_blocked_pair(p_member, g.owner_id)
         AND (v_key_int IS NULL OR (g.member_count, g.id) < (v_key_int, p_after_id))
       ORDER BY g.member_count DESC, g.id DESC
       LIMIT v_limit;
  ELSIF v_city IS NOT NULL THEN
    RETURN QUERY
      SELECT g.id, g.owner_id, g.name, g.description, g.topic, g.icon_key, g.join_rule,
             g.post_rule, g.status, g.member_count, g.max_members::int, g.city_id, g.slug,
             NULL::float8, g.member_count::text,
             gm.status, gm.role, gm.muted, gm.unread_count, gm.last_read_at, gm.joined_at,
             gm.requested_at
        FROM groups g
        LEFT JOIN group_members gm ON gm.group_id = g.id AND gm.user_id = p_member
       WHERE g.status = 'active' AND g.join_rule <> 'invite' AND g.deleted_at IS NULL
         AND g.city_id = v_city AND g.topic = p_topic
         AND NOT is_blocked_pair(p_member, g.owner_id)
         AND (v_key_int IS NULL OR (g.member_count, g.id) < (v_key_int, p_after_id))
       ORDER BY g.member_count DESC, g.id DESC
       LIMIT v_limit;
  ELSE
    RETURN QUERY
      SELECT g.id, g.owner_id, g.name, g.description, g.topic, g.icon_key, g.join_rule,
             g.post_rule, g.status, g.member_count, g.max_members::int, g.city_id, g.slug,
             NULL::float8, g.member_count::text,
             gm.status, gm.role, gm.muted, gm.unread_count, gm.last_read_at, gm.joined_at,
             gm.requested_at
        FROM groups g
        LEFT JOIN group_members gm ON gm.group_id = g.id AND gm.user_id = p_member
       WHERE g.status = 'active' AND g.join_rule <> 'invite' AND g.deleted_at IS NULL
         AND g.topic = p_topic
         AND NOT is_blocked_pair(p_member, g.owner_id)
         AND (v_key_int IS NULL OR (g.member_count, g.id) < (v_key_int, p_after_id))
       ORDER BY g.member_count DESC, g.id DESC
       LIMIT v_limit;
  END IF;
END $$;
REVOKE ALL ON FUNCTION list_groups(uuid, text, text, text, text, uuid, int) FROM PUBLIC;
COMMENT ON FUNCTION list_groups(uuid, text, text, text, text, uuid, int) IS 'One page of GET /v1/groups for the calling member (P-0534, TRX-321, GAP-MOD12-24): listed groups (active, undeleted, not invite-only, no blocked owner) by city, topic, search or distance, or the member''s active memberships; only rows 0135 lets the member read. A visibility change must touch 0135 too.';
