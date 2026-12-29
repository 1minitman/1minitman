-- 0333 · P-1143 (TRX-917; MOD-07): discovery_candidates() rewritten for speed, every rule kept.
-- Phase: function body only.
--
-- The load-test survey (P-1137, 50k members) timed the deck's query at 27.8 s for a Lagos viewer
-- and 1.1 s for a Port Harcourt one, against a 300 ms p95 budget. The planner estimated the
-- candidate pool at one row, so the shared-specs aggregate was rebuilt for every pool row
-- (O(pool²)), and each candidate made its own is_blocked_pair(), account_restriction_live(),
-- incognito_entitled() and (with deal-breakers) dealbreaker_match_count() call.
--
-- Redefined from its latest body (0303, P-1034), with the same signature, return columns, STABLE
-- SECURITY DEFINER, search_path, 0007 actor guard, tab refusal, bands, limit clamp, filters and
-- order (rule 13, user id last). What changed is how, not what:
--   * The viewer's profile, preferences and age (the old `me` CTE) and the roles that hold
--     discovery.incognito are read once into variables. No viewer profile: no rows, as before.
--   * The tab's place filter is two UNION ALL branches gated on the tab. The for_you branch
--     reads the circle through idx_profiles_geo from a one-row MATERIALIZED CTE (the viewer's
--     point and radius), as the old `me` join did, so the plan does not hang on statistics
--     (MOD-07 rule 27's plan test). The branch returns the profile columns the filters need.
--   * age_years(candidate birth date) is written out as its body (date_part of age from
--     CURRENT_DATE): an IMMUTABLE SQL function whose default reads CURRENT_DATE is not inlined,
--     and one call per candidate was a large share of the time.
--   * Blocks (either way), the viewer's hides, cooldowns (either way), the viewer's own live
--     reactions, Incognito's like-back and the live `discovery` restriction are NOT EXISTS /
--     EXISTS on indexed columns, written as the predicates of is_blocked_pair() (0071),
--     account_restriction_live() (0194) and incognito_entitled() (0303).
--   * Deal-breakers: dealbreaker_match_count(viewer, ARRAY[candidate]) = 1 (0077) inlined as its
--     deal-breaker NOT EXISTS. Its other conditions (not the viewer, profile visible, account
--     active, no block either way) are already pool filters, so the result is the same.
--   * The pool is MATERIALIZED, and each candidate's shared-spec count (shared_spec_keys()'s
--     predicate for p_match NULL, 0123) and live Spotlight are looked up by the candidate's id
--     (LATERAL and EXISTS on index-leading columns), so no step depends on the pool's row
--     estimate. The order uses the count (the keys' cardinality); the keys themselves, in the
--     same order as before, are built only for the rows returned.
-- No index is added: every lookup uses an existing one.
-- A test (change-set-0333.test.ts) keeps the 0303 body as a test-only function and checks that
-- both return the same rows in the same order across viewers, tabs, limits and deal-breakers. It
-- also pins md5(pg_get_functiondef()) of the six functions whose logic is inlined here, so a
-- change to one of them fails until this body is brought in step.
--
-- Run notes
--   * Safe to run a second time (CREATE OR REPLACE).
--   * CREATE OR REPLACE keeps the grants (roles.sql: app_api, app_worker); REVOKE FROM PUBLIC as
--     in 0303 (0326).
--   * Down: re-run 0303's definition of discovery_candidates().

CREATE OR REPLACE FUNCTION discovery_candidates(p_viewer uuid, p_tab text, p_limit integer,
                                                p_dealbreakers boolean)
RETURNS TABLE (rank integer, user_id uuid, spotlight boolean, shared_specs text[],
               last_active text, distance_band text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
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
  -- Inlined from incognito_entitled() (0303); keep in step: change-set-0333 pins it.
  -- Its predicate, for every role at once.
  SELECT COALESCE(array_agg(re.role), '{}') INTO v_incognito_roles
    FROM role_entitlements re
   WHERE re.entitlement_key = 'discovery.incognito' AND re.value = 'true'::jsonb;
  -- Inlined from shared_spec_keys() (0123); keep in step: change-set-0333 pins it.
  -- The viewer's answers that can be shared without a match: shared_spec_keys()'s predicate for
  -- p_match NULL (0123; TRX-252: only sets that need no consent and are shown on the profile,
  -- never prefer-not-to-say). The `mine` CTE below is the same set with its keys.
  SELECT COALESCE(array_agg(a.option_id), '{}') INTO v_shared_options
    FROM profile_answers a
    JOIN options o ON o.id = a.option_id
    JOIN option_sets s ON s.key = a.set_key
   WHERE a.user_id = p_viewer AND NOT o.is_prefer_not_to_say
     AND s.needs_consent IS NULL AND s.show_on_profile;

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
     WHERE v_for_you AND NOT c.is_hidden
       AND here.location IS NOT NULL AND c.location IS NOT NULL
    UNION ALL
    -- P-0940 (TRX-715): never the viewer's current home country, even when saved before a change
    -- of users.country (P-0938 refuses it on save).
    SELECT c.user_id, c.birth_date, c.gender, c.interested_in, c.intention, c.location,
           c.show_distance, c.incognito
      FROM profiles c
     WHERE NOT v_for_you AND NOT c.is_hidden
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
       -- Inlined from age_years() (0001); keep in step: change-set-0333 pins it.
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
       -- Inlined from is_blocked_pair() (0071); keep in step: change-set-0333 pins it.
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
       -- (No index leads with other_id, so this direction stays a probe of the primary key.)
       AND NOT EXISTS (SELECT 1 FROM pair_cooldowns pc
                        WHERE pc.user_id = c.user_id AND pc.other_id = p_viewer
                          AND pc.until > now())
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
       -- Inlined from account_restriction_live() (0194); keep in step: change-set-0333 pins it.
       -- A live restriction with the 'discovery' scope.
       AND c.user_id NOT IN (SELECT ar.user_id FROM account_restrictions ar
                              WHERE 'discovery' = ANY (ar.scope)
                                AND ar.lifted_at IS NULL AND ar.starts_at <= now()
                                AND (ar.ends_at IS NULL OR ar.ends_at > now()))
       -- Inlined from dealbreaker_match_count() (0077); keep in step: change-set-0333 pins it.
       -- Deal-breakers: every saved deal-breaker set with
       -- options is met by one of the candidate's answers; a set that needs consent counts only
       -- while the candidate's latest consent of its kind is a grant.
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
                               ORDER BY r.created_at DESC, r.id DESC LIMIT 1)))))
  ),
  -- Inlined from shared_spec_keys() (0123); keep in step: change-set-0333 pins it.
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
  facts AS (
    SELECT pool.user_id,
           pool.user_id IN (SELECT s.user_id FROM spotlight_rotations s
                             WHERE s.status = 'live' AND s.starts_at <= now()
                               AND s.ends_at > now()) AS spotlight,
           sh.n AS shared_count,
           CASE WHEN pool.last_active_at >= now() - interval '1 day' THEN 0
                WHEN pool.last_active_at >= now() - interval '7 days' THEN 1
                ELSE 2 END AS active_rank,
           CASE WHEN pool.km IS NULL THEN NULL
                ELSE (SELECT min(i) FROM generate_subscripts(v_bands, 1) i
                       WHERE pool.km <= v_bands[i]) END AS band_index,
           pool.km IS NOT NULL AS has_distance
      FROM pool
      -- How many keys the candidate shares (the cardinality of their keys, below); the keys
      -- themselves are built for the returned rows only.
      CROSS JOIN LATERAL (
        SELECT count(*)::integer AS n
          FROM profile_answers t
         WHERE t.user_id = pool.user_id AND t.option_id = ANY (v_shared_options)) sh
  ),
  ranked AS (
    SELECT f.*,
           row_number() OVER (ORDER BY f.spotlight DESC, f.shared_count DESC,
                                       f.active_rank,
                                       CASE WHEN f.has_distance
                                            THEN COALESCE(f.band_index, cardinality(v_bands) + 1)
                                       END NULLS LAST,
                                       f.user_id)::integer AS position
      FROM facts f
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
   WHERE r.position <= v_limit
   ORDER BY r.position;
END $$;
COMMENT ON FUNCTION discovery_candidates(uuid, text, integer, boolean) IS 'MOD-07 rule 12''s discovery query for p_viewer''s tab (for_you or international; nearby and new refused, GAP-MOD07-32/33): up to p_limit (at most 50) ranked members (rule 13), as card-safe rows only: rank, user id, Spotlight, shared spec keys (shared_spec_keys), a last-active bucket and a distance band (none when hidden). Deal-breakers apply when p_dealbreakers. 0007 actor guard. Migration 0194 (TRX-404); the international tab skips the viewer''s current home country, migration 0265 (P-0940, TRX-715); the radius is never below 2 km, the smallest band, migration 0301 (P-1032, TRX-808); Incognito applies only while entitled, migration 0303 (P-1034, TRX-810); rewritten set-based with the same rules, migration 0333 (P-1143, TRX-917).';
REVOKE ALL ON FUNCTION discovery_candidates(uuid, text, integer, boolean) FROM PUBLIC;
