-- 0303 · P-1034 (TRX-810; MOD-03, MOD-07; ADR-0064): members can set profiles.show_distance and
-- profiles.incognito (D17). Phase: expand (an entitlement key) and function bodies.
--
-- 1. discovery.incognito: a new entitlement key, Gold (SUPER) only. [TR §9] lists Incognito as a
--    Gold row and ADR-0064 keeps it apart from presence.invisible (coordinator ruling, 25 Dec 2026).
-- 2. incognito_entitled(role): whether a role holds it, read from role_entitlements.
-- 3. set_profile_privacy(): the member's own write of the two columns. A NULL argument leaves its
--    column as it is; turning Incognito on needs discovery.incognito (42501, hint the key, which
--    the API answers 403 entitlement); turning it off, and show_distance, never do. app_api keeps no
--    UPDATE on either column (roles.sql, P-0962): this definer is the one way in.
-- 4. discovery_candidates(): Incognito hides a member only while they hold the key. After a lapse
--    the stored choice is kept and applies again on a return to Gold (read-time, as Invisible).
--    Redefined from its latest body (0301, P-1032: the 2 km radius floor), changed in that one
--    place.
--
-- Run notes
--   * Safe to run a second time (ON CONFLICT DO NOTHING, CREATE OR REPLACE).
--   * Down: the 0301 body; DROP FUNCTION set_profile_privacy, incognito_entitled; DELETE the key's
--     role_entitlements rows and entitlements row.

INSERT INTO entitlements (key, value_type, description, ui_screens)
VALUES ('discovery.incognito', 'bool',
        'Incognito: only the members you liked see you in their specs (Gold; ADR-0064)', '{D17}')
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_entitlements (role, entitlement_key, value)
SELECT r.role::member_role_t, 'discovery.incognito', r.value::jsonb
  FROM (VALUES ('BASIC', 'false'), ('PENDING_REVIEW', 'false'), ('ACTIVE', 'false'),
               ('CLASSIC', 'false'), ('SUPER', 'true')) AS r(role, value)
ON CONFLICT (role, entitlement_key) DO NOTHING;

-- TRX-103 (0113): one plan-compare row per entitlement. Off until the owner's copy for the row
-- exists (GAP-MOD10-15), as calls.audio_video's is.
INSERT INTO plan_compare_rows (key, label_key, entitlement_key, sort, is_active)
VALUES ('discovery_incognito', 'compare.discovery_incognito', 'discovery.incognito', 26, false)
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION incognito_entitled(p_role member_role_t)
RETURNS boolean LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT coalesce((SELECT re.value = 'true'::jsonb FROM role_entitlements re
                    WHERE re.role = p_role AND re.entitlement_key = 'discovery.incognito'), false)
$$;
REVOKE ALL ON FUNCTION incognito_entitled(member_role_t) FROM PUBLIC;
COMMENT ON FUNCTION incognito_entitled(member_role_t) IS 'Whether a role holds discovery.incognito (P-1034, TRX-810): Incognito applies only while it does.';

CREATE OR REPLACE FUNCTION set_profile_privacy(p_member uuid, p_show_distance boolean,
                                               p_incognito boolean)
RETURNS TABLE (o_show_distance boolean, o_incognito boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  -- 0007 actor guard.
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  IF p_incognito IS TRUE AND NOT EXISTS (
       SELECT 1 FROM public.users u WHERE u.id = p_member AND incognito_entitled(u.role)) THEN
    RAISE EXCEPTION 'entitlement' USING ERRCODE = '42501', HINT = 'discovery.incognito';
  END IF;
  RETURN QUERY
    UPDATE public.profiles p
       SET show_distance = coalesce(p_show_distance, p.show_distance),
           incognito = coalesce(p_incognito, p.incognito),
           updated_at = now()
     WHERE p.user_id = p_member
    RETURNING p.show_distance, p.incognito;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
END $$;
REVOKE ALL ON FUNCTION set_profile_privacy(uuid, boolean, boolean) FROM PUBLIC;
COMMENT ON FUNCTION set_profile_privacy(uuid, boolean, boolean) IS 'D17: the member sets show_distance and incognito (P-1034, TRX-810; ADR-0064). NULL leaves a column as it is; Incognito on needs discovery.incognito (42501, hint the key). 0007 actor guard. P0002 without a profile.';

CREATE OR REPLACE FUNCTION discovery_candidates(p_viewer uuid, p_tab text, p_limit integer,
                                                p_dealbreakers boolean)
RETURNS TABLE (rank integer, user_id uuid, spotlight boolean, shared_specs text[],
               last_active text, distance_band text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 50), 0), 50);
  v_bands integer[];
BEGIN
  -- 0007 actor guard (see the header of 0007).
  IF app_current_user_id() IS NOT NULL THEN
    IF p_viewer IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  IF p_tab IS NULL OR p_tab NOT IN ('for_you', 'international') THEN
    RAISE EXCEPTION 'tab not available: %', p_tab USING ERRCODE = '22023';
  END IF;
  -- The bands: whole positive kilometres from remote config, ascending, each once; else the seed.
  SELECT array_agg(DISTINCT b ORDER BY b) INTO v_bands
    FROM remote_config rc, jsonb_array_elements(rc.value) e,
         LATERAL (SELECT (e #>> '{}')::numeric AS n) x,
         LATERAL (SELECT x.n::integer AS b) y
   WHERE rc.key = 'discovery.distance_bands_km' AND jsonb_typeof(rc.value) = 'array'
     AND jsonb_typeof(e) = 'number' AND x.n > 0 AND x.n = trunc(x.n);
  IF v_bands IS NULL THEN
    v_bands := ARRAY[2, 5, 10, 25, 50, 100];
  END IF;

  RETURN QUERY
  WITH me AS (
    SELECT p.user_id, p.gender, p.intention, p.location, p.country,
           p.birth_date,
           COALESCE(pp.show_me, p.interested_in) AS show_me,
           COALESCE(pp.age_min, 18) AS age_min, COALESCE(pp.age_max, 99) AS age_max,
           -- P-1032 (TRX-808, MOD-07 rule 15): never below the smallest distance band (2 km), so
           -- being in the deck never places a member nearer than a band can say.
           GREATEST(COALESCE(pp.max_distance_km, 500), 2) AS max_km,
           pp.intentions, COALESCE(pp.verified_only, false) AS verified_only,
           COALESCE(pp.active_this_week, false) AS active_this_week
      FROM profiles p LEFT JOIN partner_preferences pp ON pp.user_id = p.user_id
     WHERE p.user_id = p_viewer
  ),
  pool AS (
    SELECT c.user_id, u.last_active_at,
           CASE WHEN c.show_distance AND c.location IS NOT NULL AND me.location IS NOT NULL
                THEN ST_Distance(c.location, me.location) / 1000.0 END AS km
      FROM me
      JOIN profiles c ON c.user_id <> me.user_id AND NOT c.is_hidden
      JOIN users u ON u.id = c.user_id AND u.status = 'active'
      LEFT JOIN partner_preferences cp ON cp.user_id = c.user_id
     WHERE
       -- Where: the distance, or the chosen countries.
       (CASE WHEN p_tab = 'for_you'
             THEN me.location IS NOT NULL AND c.location IS NOT NULL
                  AND ST_DWithin(c.location, me.location, me.max_km * 1000.0)
             -- P-0940 (TRX-715): never the viewer's current home country, even when saved before
             -- a change of users.country (P-0938 refuses it on save).
             ELSE c.country IN (SELECT ic.country FROM international_countries ic
                                 WHERE ic.user_id = p_viewer
                                   AND ic.country IS DISTINCT FROM
                                       (SELECT u.country FROM users u WHERE u.id = p_viewer)) END)
       -- Age, gender and interest both ways; intentions one way.
       AND age_years(c.birth_date) BETWEEN me.age_min AND me.age_max
       AND age_years(me.birth_date) BETWEEN COALESCE(cp.age_min, 18) AND COALESCE(cp.age_max, 99)
       AND (me.show_me = 'both' OR (me.show_me = 'men' AND c.gender = 'man')
            OR (me.show_me = 'women' AND c.gender = 'woman'))
       AND (COALESCE(cp.show_me, c.interested_in) = 'both'
            OR (COALESCE(cp.show_me, c.interested_in) = 'men' AND me.gender = 'man')
            OR (COALESCE(cp.show_me, c.interested_in) = 'women' AND me.gender = 'woman'))
       AND (me.intentions IS NULL OR c.intention = ANY (me.intentions))
       AND (NOT me.verified_only OR u.is_verified)
       AND (NOT me.active_this_week OR u.last_active_at >= now() - interval '7 days')
       AND (NOT COALESCE(p_dealbreakers, false)
            OR dealbreaker_match_count(p_viewer, ARRAY[c.user_id]) = 1)
       -- Blocks, hides, cooldowns.
       AND NOT is_blocked_pair(p_viewer, c.user_id)
       AND NOT EXISTS (SELECT 1 FROM hidden_profiles h
                        WHERE h.user_id = p_viewer AND h.hidden_user_id = c.user_id)
       AND NOT EXISTS (SELECT 1 FROM pair_cooldowns pc
                        WHERE pc.until > now()
                          AND ((pc.user_id = p_viewer AND pc.other_id = c.user_id)
                            OR (pc.user_id = c.user_id AND pc.other_id = p_viewer)))
       -- The viewer's own reactions: a live Like or Somewhat, or a second Pass.
       AND NOT EXISTS (SELECT 1 FROM reactions r
                        WHERE r.actor_id = p_viewer AND r.target_id = c.user_id
                          AND ((r.kind IN ('like', 'somewhat') AND r.undone_at IS NULL)
                            OR (r.kind = 'pass' AND r.pass_count >= 2)))
       -- Incognito: only to members they liked. P-1034 (TRX-810): only while they hold
       -- discovery.incognito (Gold); after a lapse the stored choice is kept but not applied.
       AND (NOT (c.incognito AND incognito_entitled(u.role))
            OR EXISTS (SELECT 1 FROM reactions r
                        WHERE r.actor_id = c.user_id AND r.target_id = p_viewer
                          AND r.kind IN ('like', 'somewhat') AND r.undone_at IS NULL))
       AND NOT account_restriction_live(c.user_id, 'discovery')
  ),
  -- The viewer's answers that can be shared without a match: shared_spec_keys()'s predicate for
  -- p_match NULL (0123), set-based over the pool instead of a call per candidate (TRX-252: only
  -- sets that need no consent and are shown on the profile, never prefer-not-to-say; a set that
  -- needs consent is shared only on a match, which the deck never names).
  mine AS (
    SELECT a.option_id, a.set_key, o.sort, o.key AS option_key
      FROM profile_answers a
      JOIN options o ON o.id = a.option_id
      JOIN option_sets s ON s.key = a.set_key
     WHERE a.user_id = p_viewer AND NOT o.is_prefer_not_to_say
       AND s.needs_consent IS NULL AND s.show_on_profile
  ),
  shared AS (
    SELECT t.user_id,
           array_agg(m.set_key || ':' || m.option_key ORDER BY m.set_key, m.sort, m.option_key) AS keys
      FROM pool JOIN profile_answers t ON t.user_id = pool.user_id
      JOIN mine m ON m.option_id = t.option_id
     GROUP BY t.user_id
  ),
  live_spotlight AS (
    SELECT DISTINCT s.user_id FROM spotlight_rotations s
     WHERE s.status = 'live' AND s.starts_at <= now() AND s.ends_at > now()
  ),
  facts AS (
    SELECT pool.user_id,
           ls.user_id IS NOT NULL AS spotlight,
           COALESCE(sh.keys, '{}'::text[]) AS shared_specs,
           CASE WHEN pool.last_active_at >= now() - interval '1 day' THEN 0
                WHEN pool.last_active_at >= now() - interval '7 days' THEN 1
                ELSE 2 END AS active_rank,
           CASE WHEN pool.km IS NULL THEN NULL
                ELSE (SELECT min(i) FROM generate_subscripts(v_bands, 1) i
                       WHERE pool.km <= v_bands[i]) END AS band_index,
           pool.km IS NOT NULL AS has_distance
      FROM pool
      LEFT JOIN shared sh ON sh.user_id = pool.user_id
      LEFT JOIN live_spotlight ls ON ls.user_id = pool.user_id
  ),
  ranked AS (
    SELECT f.*,
           row_number() OVER (ORDER BY f.spotlight DESC, cardinality(f.shared_specs) DESC,
                                       f.active_rank,
                                       CASE WHEN f.has_distance
                                            THEN COALESCE(f.band_index, cardinality(v_bands) + 1)
                                       END NULLS LAST,
                                       f.user_id)::integer AS position
      FROM facts f
  )
  SELECT r.position, r.user_id, r.spotlight, r.shared_specs,
         (ARRAY['today', 'this_week', 'older'])[r.active_rank + 1],
         CASE WHEN NOT r.has_distance THEN NULL
              WHEN r.band_index IS NULL THEN v_bands[cardinality(v_bands)]::text || '+'
              ELSE v_bands[r.band_index]::text END
    FROM ranked r
   WHERE r.position <= v_limit
   ORDER BY r.position;
END $$;
COMMENT ON FUNCTION discovery_candidates(uuid, text, integer, boolean) IS 'MOD-07 rule 12''s discovery query for p_viewer''s tab (for_you or international; nearby and new refused, GAP-MOD07-32/33): up to p_limit (at most 50) ranked members (rule 13), as card-safe rows only: rank, user id, Spotlight, shared spec keys (shared_spec_keys), a last-active bucket and a distance band (none when hidden). Deal-breakers apply when p_dealbreakers. 0007 actor guard. Migration 0194 (TRX-404); the international tab skips the viewer''s current home country, migration 0265 (P-0940, TRX-715); the radius is never below 2 km, the smallest band, migration 0301 (P-1032, TRX-808); Incognito applies only while entitled, migration 0303 (P-1034, TRX-810).';
REVOKE ALL ON FUNCTION discovery_candidates(uuid, text, integer, boolean) FROM PUBLIC;
