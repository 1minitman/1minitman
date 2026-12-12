-- MOD-07-DB-followup-matches-reactions-bounds (P-0460; TRX-249). Access bounds on the discovery
-- tables, from the RLS audit (agent-ops/rls-audit-P-0443.md, items H1, M3 and M4).
--
-- 1. H1 · matches. Row-level security with one member policy: a member reads the matches they are
--    in. There is no member INSERT, UPDATE or DELETE policy: matches change through definer
--    functions only (record_reaction, decide_intro, unmatch). mark_match_seen(match) sets the
--    calling member's own seen_by_a_at or seen_by_b_at the first time, and nothing else; the match
--    read (MOD-07-API-06) calls it in place of its own UPDATE.
-- 2. M3 · reactions. The member INSERT policy goes: every member reaction is written by the
--    definer record_reaction(), which checks blocks, cooldowns and quotas and creates matches. The
--    read policy narrows: a member reads the reactions they made, and the likes and somewhats aimed
--    at them; a pass aimed at them stays unread. (mark_likes_seen, migration 0068, is unaffected.)
-- 3. M4 · discovery state. usage_counters, pair_cooldowns, reaction_history, spotlight_rotations
--    and feed_impressions: row-level security with an own-row read policy and no member write
--    policy (the definer functions and the worker, which bypasses RLS, write them).
--    hidden_profiles: own rows, all commands (the hide list is the member's own).
--    spend_spec_view() runs as its owner with the 0007 actor guard (GAP-DB05 §4.3), so it can still
--    write usage_counters for the member who calls it, and only for them. PUBLIC loses EXECUTE;
--    roles.sql grants it to app_api and app_worker.
-- 4. feed_impressions partitions. A partition is reached through its parent only, where the policy
--    applies: restrict_partition_privileges() (migration 0071) gains feed_impressions beside
--    messages, and this file applies it to the partitions that exist. The function here is a
--    superset of 0071's (its messages branch is unchanged); once 0071 is in, ensure_monthly_partitions
--    calls it for every new partition. roles.sql applies it on every run.
--
-- 5. The views over these tables run with the caller's rights (security_invoker), so the policies
--    above apply through them: v_fresh_matches (matches) and v_likes_received (reactions).
--    Migration 0071 sets the same; repeated here so 0075's bounds never depend on it.
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file (the function grants live there).
--   * Every statement is safe to run a second time.
--   * app_readonly is unaffected: it has no grant on any of these tables (roles.sql grants it
--     eight aggregate views only), and those views and materialized views run as their owner, which
--     owns the base tables and is not held by their row policies.
--   * Down: drop the policies and functions added here, disable row-level security on the eight
--     tables, restore reactions_insert and the earlier reactions_own, and spend_spec_view as INVOKER.

-- ---------------------------------------------------------------------------------------------
-- 1. matches
-- ---------------------------------------------------------------------------------------------
ALTER TABLE matches ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS matches_member_read ON matches;
CREATE POLICY matches_member_read ON matches FOR SELECT
  USING (app_current_user_id() IN (user_a, user_b));

CREATE OR REPLACE FUNCTION mark_match_seen(p_match uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH marked AS (
    UPDATE matches
       SET seen_by_a_at = CASE WHEN user_a = app_current_user_id()
                               THEN coalesce(seen_by_a_at, now()) ELSE seen_by_a_at END,
           seen_by_b_at = CASE WHEN user_b = app_current_user_id()
                               THEN coalesce(seen_by_b_at, now()) ELSE seen_by_b_at END
     WHERE id = p_match AND app_current_user_id() IN (user_a, user_b)
    RETURNING 1)
  SELECT EXISTS (SELECT 1 FROM marked);
$$;
COMMENT ON FUNCTION mark_match_seen(uuid) IS
  'Sets the calling member''s own seen_by_a_at or seen_by_b_at on a match they are in, the first time; true when they are in it. Called only by the match read (TRX-249).';
REVOKE EXECUTE ON FUNCTION mark_match_seen(uuid) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 2. reactions
-- ---------------------------------------------------------------------------------------------
DROP POLICY IF EXISTS reactions_insert ON reactions;
DROP POLICY IF EXISTS reactions_own ON reactions;
CREATE POLICY reactions_own ON reactions FOR SELECT
  USING (actor_id = app_current_user_id()
         OR (target_id = app_current_user_id() AND kind <> 'pass'));

-- ---------------------------------------------------------------------------------------------
-- 3. discovery state
-- ---------------------------------------------------------------------------------------------
ALTER TABLE usage_counters ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS usage_counters_own ON usage_counters;
CREATE POLICY usage_counters_own ON usage_counters FOR SELECT
  USING (user_id = app_current_user_id());

ALTER TABLE pair_cooldowns ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pair_cooldowns_own ON pair_cooldowns;
CREATE POLICY pair_cooldowns_own ON pair_cooldowns FOR SELECT
  USING (user_id = app_current_user_id());

ALTER TABLE reaction_history ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS reaction_history_own ON reaction_history;
CREATE POLICY reaction_history_own ON reaction_history FOR SELECT
  USING (actor_id = app_current_user_id());

ALTER TABLE spotlight_rotations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS spotlight_rotations_own ON spotlight_rotations;
CREATE POLICY spotlight_rotations_own ON spotlight_rotations FOR SELECT
  USING (user_id = app_current_user_id());

ALTER TABLE feed_impressions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS feed_impressions_own ON feed_impressions;
CREATE POLICY feed_impressions_own ON feed_impressions FOR SELECT
  USING (user_id = app_current_user_id());

ALTER TABLE hidden_profiles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS hidden_profiles_own ON hidden_profiles;
CREATE POLICY hidden_profiles_own ON hidden_profiles FOR ALL
  USING (user_id = app_current_user_id()) WITH CHECK (user_id = app_current_user_id());

-- The baseline body, with the 0007 actor guard, run as its owner.
CREATE OR REPLACE FUNCTION spend_spec_view(p_user uuid, p_local_day date)
RETURNS TABLE (o_allowed boolean, o_used int, o_limit int)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_role member_role_t; v_cap int; v_used int;
BEGIN
  -- 0007 actor guard: a member spends only their own quota.
  IF app_current_user_id() IS NOT NULL THEN
    IF p_user IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  SELECT u.role INTO v_role FROM users u WHERE u.id = p_user;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown member %', p_user USING ERRCODE = '22023'; END IF;
  v_cap := daily_spec_cap(v_role);
  INSERT INTO usage_counters (user_id, metric, period_start, period_kind, count)
  VALUES (p_user, 'specs_viewed', p_local_day, 'day', 0)
  ON CONFLICT (user_id, metric, period_start) DO NOTHING;
  SELECT c.count INTO v_used FROM usage_counters c
   WHERE c.user_id = p_user AND c.metric = 'specs_viewed' AND c.period_start = p_local_day FOR UPDATE;
  IF v_cap IS NOT NULL AND v_used >= v_cap THEN                  -- AS6 cap screen
    RETURN QUERY SELECT false, v_used, v_cap; RETURN;
  END IF;
  UPDATE usage_counters SET count = count + 1, limit_snapshot = v_cap, updated_at = now()
   WHERE user_id = p_user AND metric = 'specs_viewed' AND period_start = p_local_day;
  RETURN QUERY SELECT true, v_used + 1, v_cap;
END $$;
REVOKE EXECUTE ON FUNCTION spend_spec_view(uuid, date) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 4. feed_impressions partitions: through the parent only
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION restrict_partition_privileges(p_parent text, p_partition text)
RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_role text;
BEGIN
  -- messages (0071) and feed_impressions (0075): reached through the parent only (row policies).
  IF p_parent IN ('messages', 'feed_impressions') THEN
    FOREACH v_role IN ARRAY ARRAY['app_api', 'app_admin_api'] LOOP
      IF to_regrole(v_role) IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', p_partition, v_role);
      END IF;
    END LOOP;
  END IF;
END $$;
COMMENT ON FUNCTION restrict_partition_privileges(text, text) IS 'Takes the direct grants of app_api and app_admin_api off a partition of messages or feed_impressions, so its rows are read only through the parent (row policies, column grants). Called by ensure_monthly_partitions for each partition it creates and by roles.sql for every existing one. Migrations 0071 (TRX-243) and 0075 (TRX-249).';
REVOKE EXECUTE ON FUNCTION restrict_partition_privileges(text, text) FROM PUBLIC;

DO $$
DECLARE p record;
BEGIN
  FOR p IN SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
            WHERE i.inhparent = 'public.feed_impressions'::regclass
  LOOP
    PERFORM restrict_partition_privileges('feed_impressions', p.relname);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------------------------
-- 5. Views over these tables run as the caller
-- ---------------------------------------------------------------------------------------------
ALTER VIEW v_fresh_matches SET (security_invoker = true);
ALTER VIEW v_likes_received SET (security_invoker = true);
