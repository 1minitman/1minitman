-- 0383 · P-1441 (TRX-1216; GAP-MOD16-71; coordinator, 2 Jan 2027): a member's own profile pause,
-- "Just need a break?" (AS2; D17).
-- Phase: expand; one nullable column, one function, four functions redefined with one condition
-- each; nothing else.
--
-- profiles.is_hidden is set by admin actions, sanctions and deletion, so a member un-pausing must
-- never un-hide a profile hidden for those reasons: the pause is its own column.
--
-- profiles.paused_at: when the member paused, null while not paused. While set:
--   * others do not find them: every discovery read joins `paused_at IS NULL` to `NOT is_hidden`
--     (below: discovery_candidates, deck_recheck, dealbreaker_match_count; in the API: the deck's
--     visibility, the preferences count, Spotlight's eligibility);
--   * no new contact reaches them: a like or pass on them is refused as on a hidden profile, and
--     so is a Direct Spec (send_direct_spec, below);
--   * they start no new contact: their own Direct Spec is refused here (55000 'profile paused');
--     their deck and their likes and passes are refused by the API (409 profile_paused);
--   * their pending likes are not listed to the people they liked (the API's likes reads);
--   * matches, chats and the profile a match or chat partner reads are unchanged
--     (member_profile_shown, profiles_read, member_listed and shared_spec_keys do not read it).
-- No one is told. There is no automatic end: the member resumes. Erasure removes it with the row.
--
-- set_profile_pause(p_member, p_paused): the member API's only write (app_api has no UPDATE on
-- profiles, P-0962); the 0007 actor guard; P0002 without a profile; returns paused_at. Pausing
-- again keeps the first paused_at; resuming clears it.
--
-- The four functions are as last defined (0341, 0338, 0077, 0301), each with the one paused_at
-- condition added (and send_direct_spec's sender check).
--
--   * Down: the four functions as before (from 0341, 0338, 0077, 0301);
--     DROP FUNCTION set_profile_pause(uuid, boolean); ALTER TABLE profiles DROP COLUMN paused_at.

ALTER TABLE profiles ADD COLUMN paused_at timestamptz;
COMMENT ON COLUMN profiles.paused_at IS
  'P-1441 (TRX-1216, GAP-MOD16-71): when the member paused their profile ("Just need a break?", AS2); null while not paused. Set only by set_profile_pause(). While set: out of discovery, no new contact either way, matches and chats unchanged. Separate from is_hidden (admin, sanction, deletion). PII: none.';

CREATE OR REPLACE FUNCTION set_profile_pause(p_member uuid, p_paused boolean)
RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_at timestamptz;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g
                         WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  IF p_paused IS NULL THEN
    RAISE EXCEPTION 'paused required' USING ERRCODE = '22023';
  END IF;
  UPDATE profiles
     SET paused_at = CASE WHEN p_paused THEN coalesce(paused_at, now()) END
   WHERE user_id = p_member
  RETURNING paused_at INTO v_at;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no profile' USING ERRCODE = 'P0002';
  END IF;
  RETURN v_at;
END $$;
COMMENT ON FUNCTION set_profile_pause(uuid, boolean) IS
  'AS2 and D17: the member pauses or resumes their profile (P-1441, TRX-1216). Pausing again keeps the first paused_at; resuming clears it. Never touches is_hidden. 0007 actor guard; P0002 without a profile. Migration 0383.';
REVOKE ALL ON FUNCTION set_profile_pause(uuid, boolean) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.discovery_candidates(p_viewer uuid, p_tab text, p_limit integer, p_dealbreakers boolean)
 RETURNS TABLE(rank integer, user_id uuid, spotlight boolean, shared_specs text[], last_active text, distance_band text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 50), 0), 50);
  v_bands integer[];
  v_for_you boolean := p_tab = 'for_you';
  v_dealbreakers boolean := COALESCE(p_dealbreakers, false);
  v_gender gender_t;
  v_location geography;
  v_age integer;
  v_show_me interest_t;
  v_age_min integer;
  v_age_max integer;
  v_max_km integer;
  v_intentions intention_t[];
  v_verified_only boolean;
  v_active_week boolean;
  v_incognito_roles member_role_t[];
  v_shared_options smallint[];
  v_dealbreaker_sets text[] := '{}';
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

  -- The viewer, once. Without a profile there is no deck.
  SELECT p.gender, p.location, age_years(p.birth_date),
         COALESCE(pp.show_me, p.interested_in),
         COALESCE(pp.age_min, 18), COALESCE(pp.age_max, 99),
         -- P-1032 (TRX-808, MOD-07 rule 15): never below the smallest distance band (2 km), so
         -- being in the deck never places a member nearer than a band can say.
         GREATEST(COALESCE(pp.max_distance_km, 500), 2),
         pp.intentions, COALESCE(pp.verified_only, false), COALESCE(pp.active_this_week, false)
    INTO v_gender, v_location, v_age, v_show_me, v_age_min, v_age_max, v_max_km,
         v_intentions, v_verified_only, v_active_week
    FROM profiles p LEFT JOIN partner_preferences pp ON pp.user_id = p.user_id
   WHERE p.user_id = p_viewer;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  -- Inlined from incognito_entitled() (0303); keep in step: change-set-0341 pins it.
  -- Its predicate, for every role at once.
  SELECT COALESCE(array_agg(re.role), '{}') INTO v_incognito_roles
    FROM role_entitlements re
   WHERE re.entitlement_key = 'discovery.incognito' AND re.value = 'true'::jsonb;
  -- Inlined from shared_spec_keys() (0123); keep in step: change-set-0341 pins it.
  -- The viewer's answers that can be shared without a match: shared_spec_keys()'s predicate for
  -- p_match NULL (0123; TRX-252: only sets that need no consent and are shown on the profile,
  -- never prefer-not-to-say). The `mine` CTE below is the same set with its keys.
  SELECT COALESCE(array_agg(a.option_id), '{}') INTO v_shared_options
    FROM profile_answers a
    JOIN options o ON o.id = a.option_id
    JOIN option_sets s ON s.key = a.set_key
   WHERE a.user_id = p_viewer AND NOT o.is_prefer_not_to_say
     AND s.needs_consent IS NULL AND s.show_on_profile;
  -- Inlined from dealbreaker_match_count() (0077); keep in step: change-set-0341 pins it.
  -- The viewer's deal-breaker sets that have options, once; a set without options asks nothing.
  IF v_dealbreakers THEN
    SELECT COALESCE(array_agg(s.set_key), '{}') INTO v_dealbreaker_sets
      FROM partner_preference_sections s
     WHERE s.user_id = p_viewer AND s.is_dealbreaker
       AND EXISTS (SELECT 1 FROM partner_preference_options o
                    WHERE o.user_id = p_viewer AND o.set_key = s.set_key);
  END IF;

  RETURN QUERY
  -- The viewer's point and radius as a one-row MATERIALIZED CTE, as the old `me` was: the planner
  -- cannot fold them into constants, so it reads the circle through idx_profiles_geo (a
  -- parameterised index scan) instead of sizing a whole-table scan on stale statistics.
  WITH here AS MATERIALIZED (
    SELECT v_location AS location, v_max_km * 1000.0 AS metres
  ),
  place AS (
    -- Where: the distance, or the chosen countries.
    SELECT c.user_id, c.birth_date, c.gender, c.interested_in, c.intention, c.location,
           c.show_distance, c.incognito
      FROM here JOIN profiles c ON ST_DWithin(c.location, here.location, here.metres)
     WHERE v_for_you AND NOT c.is_hidden AND c.paused_at IS NULL
       AND here.location IS NOT NULL AND c.location IS NOT NULL
    UNION ALL
    -- P-0940 (TRX-715): never the viewer's current home country, even when saved before a change
    -- of users.country (P-0938 refuses it on save).
    SELECT c.user_id, c.birth_date, c.gender, c.interested_in, c.intention, c.location,
           c.show_distance, c.incognito
      FROM profiles c
     WHERE NOT v_for_you AND NOT c.is_hidden AND c.paused_at IS NULL
       AND c.country IN (SELECT ic.country FROM international_countries ic
                          WHERE ic.user_id = p_viewer
                            AND ic.country IS DISTINCT FROM
                                (SELECT u.country FROM users u WHERE u.id = p_viewer))
  ),
  pool AS MATERIALIZED (
    SELECT c.user_id, u.last_active_at,
           CASE WHEN c.show_distance AND c.location IS NOT NULL AND v_location IS NOT NULL
                THEN ST_Distance(c.location, v_location) / 1000.0 END AS km
      FROM place c
      JOIN users u ON u.id = c.user_id AND u.status = 'active'
      LEFT JOIN partner_preferences cp ON cp.user_id = c.user_id
     WHERE c.user_id <> p_viewer
       -- Age, gender and interest both ways; intentions one way.
       -- Inlined from age_years() (0001); keep in step: change-set-0341 pins it.
       -- age_years(c.birth_date) written out: the call is not inlined (an IMMUTABLE
       -- function whose default reads CURRENT_DATE), and a call per candidate costs ~1 ms per 100.
       AND date_part('year', age(CURRENT_DATE, c.birth_date))::int BETWEEN v_age_min AND v_age_max
       AND v_age BETWEEN COALESCE(cp.age_min, 18) AND COALESCE(cp.age_max, 99)
       AND (v_show_me = 'both' OR (v_show_me = 'men' AND c.gender = 'man')
            OR (v_show_me = 'women' AND c.gender = 'woman'))
       AND (COALESCE(cp.show_me, c.interested_in) = 'both'
            OR (COALESCE(cp.show_me, c.interested_in) = 'men' AND v_gender = 'man')
            OR (COALESCE(cp.show_me, c.interested_in) = 'women' AND v_gender = 'woman'))
       AND (v_intentions IS NULL OR c.intention = ANY (v_intentions))
       AND (NOT v_verified_only OR u.is_verified)
       AND (NOT v_active_week OR u.last_active_at >= now() - interval '7 days')
       -- The viewer's own sets are read once each (an index scan on the viewer's id) and probed
       -- as a hash: NOT IN over NOT NULL columns is NOT EXISTS.
       -- Inlined from is_blocked_pair() (0071); keep in step: change-set-0341 pins it.
       -- Blocks either way.
       AND c.user_id NOT IN (SELECT b.blocked_id FROM blocks b
                              WHERE b.blocker_id = p_viewer AND b.unblocked_at IS NULL)
       AND c.user_id NOT IN (SELECT b.blocker_id FROM blocks b
                              WHERE b.blocked_id = p_viewer AND b.unblocked_at IS NULL)
       -- Hides, cooldowns either way.
       AND c.user_id NOT IN (SELECT h.hidden_user_id FROM hidden_profiles h
                              WHERE h.user_id = p_viewer)
       AND c.user_id NOT IN (SELECT pc.other_id FROM pair_cooldowns pc
                              WHERE pc.user_id = p_viewer AND pc.until > now())
       -- The other direction read once through idx_pair_cooldowns_other (this migration).
       AND c.user_id NOT IN (SELECT pc.user_id FROM pair_cooldowns pc
                              WHERE pc.other_id = p_viewer AND pc.until > now())
       -- The viewer's own reactions: a live Like or Somewhat, or a second Pass.
       AND c.user_id NOT IN (SELECT r.target_id FROM reactions r
                              WHERE r.actor_id = p_viewer
                                AND ((r.kind IN ('like', 'somewhat') AND r.undone_at IS NULL)
                                  OR (r.kind = 'pass' AND r.pass_count >= 2)))
       -- Incognito: only to members they liked. P-1034 (TRX-810): only while they hold
       -- discovery.incognito (Gold); after a lapse the stored choice is kept but not applied.
       AND (NOT (c.incognito AND u.role = ANY (v_incognito_roles))
            OR EXISTS (SELECT 1 FROM reactions r
                        WHERE r.actor_id = c.user_id AND r.target_id = p_viewer
                          AND r.kind IN ('like', 'somewhat') AND r.undone_at IS NULL))
       -- Inlined from account_restriction_live() (0194); keep in step: change-set-0341 pins it.
       -- A live restriction with the 'discovery' scope.
       AND c.user_id NOT IN (SELECT ar.user_id FROM account_restrictions ar
                              WHERE 'discovery' = ANY (ar.scope)
                                AND ar.lifted_at IS NULL AND ar.starts_at <= now()
                                AND (ar.ends_at IS NULL OR ar.ends_at > now()))
  ),
  -- Inlined from dealbreaker_match_count() (0077); keep in step: change-set-0341 pins it.
  -- Deal-breakers, for the whole pool at once: every deal-breaker set with options is met by one
  -- of the candidate's answers; a set that needs consent counts only while the candidate's latest
  -- consent of its kind is a grant. A candidate passes when the sets met number all of them.
  met AS MATERIALIZED (
    SELECT a.user_id
      FROM pool
      JOIN profile_answers a ON a.user_id = pool.user_id
      JOIN partner_preference_options o
        ON o.user_id = p_viewer AND o.option_id = a.option_id
       AND o.set_key = ANY (v_dealbreaker_sets)
      JOIN option_sets os ON os.key = a.set_key
     WHERE cardinality(v_dealbreaker_sets) > 0
       AND (os.needs_consent IS NULL
            OR (SELECT r.action = 'granted' FROM consent_records r
                 WHERE r.user_id = a.user_id AND r.kind = os.needs_consent
                 ORDER BY r.created_at DESC, r.id DESC LIMIT 1))
     GROUP BY a.user_id
    HAVING count(DISTINCT o.set_key) = cardinality(v_dealbreaker_sets)
  ),
  kept AS (
    SELECT pool.* FROM pool
     WHERE cardinality(v_dealbreaker_sets) = 0
        OR pool.user_id IN (SELECT met.user_id FROM met)
  ),
  -- Inlined from shared_spec_keys() (0123); keep in step: change-set-0341 pins it.
  -- The viewer's answers that can be shared without a match: shared_spec_keys()'s predicate for
  -- p_match NULL (0123; TRX-252: only sets that need no consent and are shown on the profile,
  -- never prefer-not-to-say; a set that needs consent is shared only on a match, which the deck
  -- never names).
  mine AS MATERIALIZED (
    SELECT a.option_id, a.set_key, o.sort, o.key AS option_key
      FROM profile_answers a
      JOIN options o ON o.id = a.option_id
      JOIN option_sets s ON s.key = a.set_key
     WHERE a.user_id = p_viewer AND NOT o.is_prefer_not_to_say
       AND s.needs_consent IS NULL AND s.show_on_profile
  ),
  -- How many keys each member shares (the cardinality of their keys, below), counted once for
  -- every holder of the viewer's options through idx_profile_answers_option (this migration) and
  -- joined by hash; the keys themselves are built for the returned rows only.
  shared AS MATERIALIZED (
    SELECT t.user_id, count(*)::integer AS n
      FROM profile_answers t
     WHERE t.option_id = ANY (v_shared_options)
     GROUP BY t.user_id
  ),
  facts AS (
    SELECT kept.user_id,
           kept.user_id IN (SELECT s.user_id FROM spotlight_rotations s
                             WHERE s.status = 'live' AND s.starts_at <= now()
                               AND s.ends_at > now()) AS spotlight,
           COALESCE(sh.n, 0) AS shared_count,
           CASE WHEN kept.last_active_at >= now() - interval '1 day' THEN 0
                WHEN kept.last_active_at >= now() - interval '7 days' THEN 1
                ELSE 2 END AS active_rank,
           -- The first band at or above the distance, as an expression: the bands are ascending
           -- whole kilometres, so the bands below km are those at or below ceil(km) - 1, and
           -- width_bucket counts them. Past the last band: none.
           CASE WHEN kept.km IS NULL THEN NULL
                ELSE NULLIF(width_bucket(ceil(kept.km)::integer - 1, v_bands) + 1,
                            cardinality(v_bands) + 1) END AS band_index,
           kept.km IS NOT NULL AS has_distance
      FROM kept
      LEFT JOIN shared sh ON sh.user_id = kept.user_id
  ),
  -- Rule 13's order, bounded: the planner keeps only the top rows (a top-N sort), and only those
  -- are numbered.
  top AS (
    SELECT f.*
      FROM facts f
     ORDER BY f.spotlight DESC, f.shared_count DESC, f.active_rank,
              CASE WHEN f.has_distance THEN COALESCE(f.band_index, cardinality(v_bands) + 1)
              END NULLS LAST,
              f.user_id
     LIMIT v_limit
  ),
  ranked AS (
    SELECT t.*,
           row_number() OVER (ORDER BY t.spotlight DESC, t.shared_count DESC,
                                       t.active_rank,
                                       CASE WHEN t.has_distance
                                            THEN COALESCE(t.band_index, cardinality(v_bands) + 1)
                                       END NULLS LAST,
                                       t.user_id)::integer AS position
      FROM top t
  )
  SELECT r.position, r.user_id, r.spotlight,
         COALESCE((SELECT array_agg(m.set_key || ':' || m.option_key
                                    ORDER BY m.set_key, m.sort, m.option_key)
                     FROM profile_answers t JOIN mine m ON m.option_id = t.option_id
                    WHERE t.user_id = r.user_id), '{}'::text[]),
         (ARRAY['today', 'this_week', 'older'])[r.active_rank + 1],
         CASE WHEN NOT r.has_distance THEN NULL
              WHEN r.band_index IS NULL THEN v_bands[cardinality(v_bands)]::text || '+'
              ELSE v_bands[r.band_index]::text END
    FROM ranked r
   ORDER BY r.position;
END $function$;

CREATE OR REPLACE FUNCTION public.deck_recheck(p_viewer uuid, p_tab text, p_ids uuid[], p_dealbreakers boolean)
 RETURNS SETOF uuid
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_for_you boolean := p_tab = 'for_you';
  v_dealbreakers boolean := COALESCE(p_dealbreakers, false);
  v_gender gender_t;
  v_location geography;
  v_age integer;
  v_show_me interest_t;
  v_age_min integer;
  v_age_max integer;
  v_max_km integer;
  v_intentions intention_t[];
  v_verified_only boolean;
  v_active_week boolean;
  v_incognito_roles member_role_t[];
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
  -- A deck list holds at most 50 ids (the API's DECK_CACHE_SIZE).
  IF cardinality(p_ids) > 50 THEN
    RAISE EXCEPTION 'at most 50 ids: %', cardinality(p_ids) USING ERRCODE = '22023';
  END IF;

  -- The viewer, once, as discovery_candidates() (0333). Without a profile there is no deck.
  SELECT p.gender, p.location, age_years(p.birth_date),
         COALESCE(pp.show_me, p.interested_in),
         COALESCE(pp.age_min, 18), COALESCE(pp.age_max, 99),
         -- P-1032 (TRX-808, MOD-07 rule 15): never below the smallest distance band (2 km).
         GREATEST(COALESCE(pp.max_distance_km, 500), 2),
         pp.intentions, COALESCE(pp.verified_only, false), COALESCE(pp.active_this_week, false)
    INTO v_gender, v_location, v_age, v_show_me, v_age_min, v_age_max, v_max_km,
         v_intentions, v_verified_only, v_active_week
    FROM profiles p LEFT JOIN partner_preferences pp ON pp.user_id = p.user_id
   WHERE p.user_id = p_viewer;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  -- incognito_entitled()'s predicate (0303), for every role at once, as 0333.
  SELECT COALESCE(array_agg(re.role), '{}') INTO v_incognito_roles
    FROM role_entitlements re
   WHERE re.entitlement_key = 'discovery.incognito' AND re.value = 'true'::jsonb;

  RETURN QUERY
  SELECT c.user_id
    FROM profiles c
    JOIN users u ON u.id = c.user_id AND u.status = 'active'
    LEFT JOIN partner_preferences cp ON cp.user_id = c.user_id
   WHERE c.user_id = ANY (p_ids)
     AND NOT c.is_hidden AND c.paused_at IS NULL
     -- Where: the distance, or the chosen countries (P-0940, TRX-715: never the viewer's current
     -- home country).
     AND ((v_for_you AND v_location IS NOT NULL AND c.location IS NOT NULL
           AND ST_DWithin(c.location, v_location, v_max_km * 1000.0))
          OR (NOT v_for_you
              AND c.country IN (SELECT ic.country FROM international_countries ic
                                 WHERE ic.user_id = p_viewer
                                   AND ic.country IS DISTINCT FROM
                                       (SELECT vu.country FROM users vu WHERE vu.id = p_viewer))))
     AND c.user_id <> p_viewer
     -- Age, gender and interest both ways; intentions one way.
     AND date_part('year', age(CURRENT_DATE, c.birth_date))::int BETWEEN v_age_min AND v_age_max
     AND v_age BETWEEN COALESCE(cp.age_min, 18) AND COALESCE(cp.age_max, 99)
     AND (v_show_me = 'both' OR (v_show_me = 'men' AND c.gender = 'man')
          OR (v_show_me = 'women' AND c.gender = 'woman'))
     AND (COALESCE(cp.show_me, c.interested_in) = 'both'
          OR (COALESCE(cp.show_me, c.interested_in) = 'men' AND v_gender = 'man')
          OR (COALESCE(cp.show_me, c.interested_in) = 'women' AND v_gender = 'woman'))
     AND (v_intentions IS NULL OR c.intention = ANY (v_intentions))
     AND (NOT v_verified_only OR u.is_verified)
     AND (NOT v_active_week OR u.last_active_at >= now() - interval '7 days')
     -- Blocks either way.
     AND NOT EXISTS (SELECT 1 FROM blocks b
                      WHERE b.blocker_id = p_viewer AND b.blocked_id = c.user_id
                        AND b.unblocked_at IS NULL)
     AND NOT EXISTS (SELECT 1 FROM blocks b
                      WHERE b.blocker_id = c.user_id AND b.blocked_id = p_viewer
                        AND b.unblocked_at IS NULL)
     -- The viewer's hides; cooldowns either way.
     AND NOT EXISTS (SELECT 1 FROM hidden_profiles h
                      WHERE h.user_id = p_viewer AND h.hidden_user_id = c.user_id)
     AND NOT EXISTS (SELECT 1 FROM pair_cooldowns pc
                      WHERE pc.user_id = p_viewer AND pc.other_id = c.user_id
                        AND pc.until > now())
     AND NOT EXISTS (SELECT 1 FROM pair_cooldowns pc
                      WHERE pc.user_id = c.user_id AND pc.other_id = p_viewer
                        AND pc.until > now())
     -- The viewer's own reactions: a live Like or Somewhat, or a second Pass.
     AND NOT EXISTS (SELECT 1 FROM reactions r
                      WHERE r.actor_id = p_viewer AND r.target_id = c.user_id
                        AND ((r.kind IN ('like', 'somewhat') AND r.undone_at IS NULL)
                          OR (r.kind = 'pass' AND r.pass_count >= 2)))
     -- Incognito: only to members they liked, while they hold discovery.incognito (P-1034).
     AND (NOT (c.incognito AND u.role = ANY (v_incognito_roles))
          OR EXISTS (SELECT 1 FROM reactions r
                      WHERE r.actor_id = c.user_id AND r.target_id = p_viewer
                        AND r.kind IN ('like', 'somewhat') AND r.undone_at IS NULL))
     -- A live restriction with the 'discovery' scope.
     AND NOT EXISTS (SELECT 1 FROM account_restrictions ar
                      WHERE ar.user_id = c.user_id AND 'discovery' = ANY (ar.scope)
                        AND ar.lifted_at IS NULL AND ar.starts_at <= now()
                        AND (ar.ends_at IS NULL OR ar.ends_at > now()))
     -- Deal-breakers: every saved deal-breaker set with options is met by one of the candidate's
     -- answers; a set that needs consent counts only while the candidate's latest consent of its
     -- kind is a grant.
     AND (NOT v_dealbreakers OR NOT EXISTS (
           SELECT 1 FROM partner_preference_sections s
            WHERE s.user_id = p_viewer AND s.is_dealbreaker
              AND EXISTS (SELECT 1 FROM partner_preference_options o
                           WHERE o.user_id = p_viewer AND o.set_key = s.set_key)
              AND NOT EXISTS (
                SELECT 1 FROM profile_answers a
                  JOIN partner_preference_options o
                    ON o.user_id = p_viewer AND o.set_key = s.set_key AND o.option_id = a.option_id
                  JOIN option_sets os ON os.key = a.set_key
                 WHERE a.user_id = c.user_id
                   AND (os.needs_consent IS NULL
                        OR (SELECT r.action = 'granted' FROM consent_records r
                             WHERE r.user_id = c.user_id AND r.kind = os.needs_consent
                             ORDER BY r.created_at DESC, r.id DESC LIMIT 1)))));
END $function$;

CREATE OR REPLACE FUNCTION public.dealbreaker_match_count(p_viewer uuid, p_candidates uuid[])
 RETURNS integer
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE v_n integer;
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
  SELECT count(*)::int INTO v_n
    FROM (SELECT DISTINCT c FROM unnest(p_candidates) AS c) cand
   WHERE cand.c IS DISTINCT FROM p_viewer
     -- Only profiles the viewer may see: not hidden, active, no block either way.
     AND EXISTS (SELECT 1 FROM profiles p JOIN users u ON u.id = p.user_id
                  WHERE p.user_id = cand.c AND NOT p.is_hidden AND p.paused_at IS NULL
                   AND u.status = 'active')
     AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.unblocked_at IS NULL
                      AND ((b.blocker_id = p_viewer AND b.blocked_id = cand.c)
                        OR (b.blocker_id = cand.c AND b.blocked_id = p_viewer)))
     -- Every saved deal-breaker set with options is met by one of the candidate's answers; a set
     -- that needs consent counts only while the candidate's latest consent of its kind is a grant.
     AND NOT EXISTS (
       SELECT 1 FROM partner_preference_sections s
        WHERE s.user_id = p_viewer AND s.is_dealbreaker
          AND EXISTS (SELECT 1 FROM partner_preference_options o
                       WHERE o.user_id = p_viewer AND o.set_key = s.set_key)
          AND NOT EXISTS (
            SELECT 1 FROM profile_answers a
              JOIN partner_preference_options o
                ON o.user_id = p_viewer AND o.set_key = s.set_key AND o.option_id = a.option_id
              JOIN option_sets os ON os.key = a.set_key
             WHERE a.user_id = cand.c
               AND (os.needs_consent IS NULL
                    OR (SELECT r.action = 'granted' FROM consent_records r
                         WHERE r.user_id = cand.c AND r.kind = os.needs_consent
                         ORDER BY r.created_at DESC, r.id DESC LIMIT 1))));
  RETURN v_n;
END $function$;

CREATE OR REPLACE FUNCTION public.send_direct_spec(p_sender uuid, p_target uuid, p_note text, p_prompt_answer uuid, p_spam_score real, p_filtered boolean, p_week_limit integer, p_abroad_limit integer, p_expiry_days integer)
 RETURNS TABLE(o_id uuid, o_conversation_id uuid, o_status dm_status_t, o_is_cross_border boolean, o_created_at timestamp with time zone, o_expires_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_sender_country text; v_target_country text; v_cross boolean;
  v_count int; v_gold_since timestamptz; v_conv uuid; v_req public.dm_requests%ROWTYPE;
  v_a uuid := least(p_sender, p_target); v_b uuid := greatest(p_sender, p_target);
BEGIN
  -- 0007 actor guard.
  IF app_current_user_id() IS NOT NULL THEN
    IF p_sender IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  -- 0383 (P-1441): a paused member starts no new contact until they resume.
  IF EXISTS (SELECT 1 FROM public.profiles p WHERE p.user_id = p_sender AND p.paused_at IS NOT NULL) THEN
    RAISE EXCEPTION 'profile paused' USING ERRCODE = '55000';
  END IF;
  -- One sender at a time (the quota), and one pair at a time (two members writing to each other).
  PERFORM pg_advisory_xact_lock(hashtext('dm.send'), hashtext(p_sender::text));
  PERFORM pg_advisory_xact_lock(hashtext('dm.pair'), hashtext(v_a::text || v_b::text));

  IF p_target = p_sender
     OR NOT EXISTS (SELECT 1 FROM public.users u JOIN public.profiles p ON p.user_id = u.id
                     WHERE u.id = p_target AND u.status = 'active' AND NOT p.is_hidden
                       AND p.paused_at IS NULL)
     OR public.is_blocked_pair(p_sender, p_target)
     -- 0301 (P-1032, TRX-808): an Incognito target who has not liked the sender (a live Like or
     -- Somewhat of theirs, discovery_candidates()'s predicate, TRX-040), or one under a live
     -- discovery restriction, reads exactly as a hidden or blocked one.
     OR (EXISTS (SELECT 1 FROM public.profiles p WHERE p.user_id = p_target AND p.incognito)
         AND NOT EXISTS (SELECT 1 FROM public.reactions r
                          WHERE r.actor_id = p_target AND r.target_id = p_sender
                            AND r.kind IN ('like', 'somewhat') AND r.undone_at IS NULL))
     OR public.account_restriction_live(p_target, 'discovery') THEN
    RAISE EXCEPTION 'unreachable' USING ERRCODE = 'P0002';
  END IF;
  IF EXISTS (SELECT 1 FROM public.account_restrictions r
              WHERE r.user_id = p_sender AND r.lifted_at IS NULL AND r.starts_at <= now()
                AND (r.ends_at IS NULL OR r.ends_at > now())
                AND r.scope && ARRAY['direct_specs']::text[]) THEN
    RAISE EXCEPTION 'restricted' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM public.conversations c
              WHERE c.user_a = v_a AND c.user_b = v_b AND c.state <> 'closed')
     OR EXISTS (SELECT 1 FROM public.dm_requests d
                 WHERE d.sender_id = p_sender AND d.recipient_id = p_target AND d.status = 'pending') THEN
    RAISE EXCEPTION 'conversation exists' USING ERRCODE = '23505';
  END IF;
  IF p_week_limit IS NOT NULL THEN
    SELECT count(*) INTO v_count FROM public.dm_requests d
     WHERE d.sender_id = p_sender AND d.kind = 'direct_spec'
       AND d.created_at >= date_trunc('week', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
    IF v_count >= p_week_limit THEN
      RAISE EXCEPTION 'week limit' USING ERRCODE = '53400', DETAIL = v_count::text;
    END IF;
  END IF;
  SELECT u.country INTO v_sender_country FROM public.users u WHERE u.id = p_sender;
  SELECT u.country INTO v_target_country FROM public.users u WHERE u.id = p_target;
  v_cross := v_sender_country IS NOT NULL AND v_target_country IS NOT NULL
             AND v_sender_country <> v_target_country;
  IF v_cross AND p_abroad_limit IS NOT NULL THEN
    SELECT max(h.created_at) INTO v_gold_since FROM public.role_history h
     WHERE h.user_id = p_sender AND h.to_plan = 'gold' AND h.from_plan IS DISTINCT FROM 'gold';
    IF v_gold_since IS NOT NULL AND v_gold_since > now() - interval '7 days' THEN
      SELECT count(*) INTO v_count FROM public.dm_requests d
       WHERE d.sender_id = p_sender AND d.kind = 'direct_spec' AND d.is_cross_border
         AND d.created_at >= v_gold_since;
      IF v_count >= p_abroad_limit THEN
        RAISE EXCEPTION 'abroad limit' USING ERRCODE = '53400', DETAIL = v_count::text;
      END IF;
    END IF;
  END IF;
  IF p_prompt_answer IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.prompt_answers a
        WHERE a.id = p_prompt_answer AND a.user_id = p_target
          AND a.moderation_status = 'approved' AND a.removed_at IS NULL) THEN
    RAISE EXCEPTION 'prompt answer not found' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.conversations (kind, user_a, user_b, state)
  VALUES ('direct_spec', v_a, v_b, 'request')
  RETURNING id INTO v_conv;
  INSERT INTO public.conversation_participants (conversation_id, user_id)
  VALUES (v_conv, p_sender), (v_conv, p_target);
  INSERT INTO public.dm_requests (conversation_id, sender_id, recipient_id, kind, note, status,
                                  is_cross_border, spam_score, expires_at, replied_prompt_answer_id)
  VALUES (v_conv, p_sender, p_target, 'direct_spec', p_note,
          CASE WHEN p_filtered THEN 'filtered' ELSE 'pending' END::dm_status_t,
          v_cross, p_spam_score,
          now() + make_interval(days => coalesce(p_expiry_days, 14)), p_prompt_answer)
  RETURNING * INTO v_req;
  RETURN QUERY SELECT v_req.id, v_req.conversation_id, v_req.status, v_req.is_cross_border,
                      v_req.created_at, v_req.expires_at;
END $function$;
