-- 0338 · P-1160 (TRX-934; MOD-07): deck_recheck(), every exclusion of the deck applied live to a
-- cached page. Phase: expand (one new function and its grant; no table, column or index changes).
--
-- The deck serves pages from a saved list of discovery_candidates() ids (MOD-07 rule 12, the 50
-- cached per tab). Since P-1155 (TRX-929) the member API rechecks the page's ids before they become
-- cards, in the viewer's member transaction. Three of the function's exclusions read the
-- candidate's own rows (their age range and wanted genders in partner_preferences, and their
-- cooldown towards the viewer in pair_cooldowns), which row policies keep to the candidate, so
-- those three applied when the list was built only. Cached deck pages now apply every exclusion
-- rule live through one definer, and the member API holds no copy of the rules.
--
-- deck_recheck(p_viewer, p_tab, p_ids, p_dealbreakers) returns the ids of p_ids that pass every
-- exclusion of discovery_candidates() (0333) for the viewer's tab, each once, in no order:
--   * Same kind as discovery_candidates(): plpgsql STABLE SECURITY DEFINER, search_path
--     public, pg_temp, the 0007 actor guard (the caller rechecks only for themselves), the same tab
--     refusal (22023) and no rows when the viewer has no profile.
--   * At most 50 ids a call, the size of a deck list (the API's DECK_CACHE_SIZE, the 50 cached per
--     tab, and discovery_candidates()' own limit): more are refused with 22023, as an unknown tab
--     is. A NULL or empty list gives no rows. The ids are the server-held deck list's (the API's
--     cached feed:{user}:{tab} list, or a fresh discovery_candidates() result), never a request's.
--   * The viewer's facts are read once into variables, as 0333 reads them; the roles that hold
--     discovery.incognito come from role_entitlements, so Incognito needs no fact from the API.
--     Deal-breakers apply when p_dealbreakers, the flag discovery_candidates() takes, which the API
--     resolves from the viewer's plan (profile.premium_sections) for both calls alike.
--   * The candidates are the rows of p_ids only (profiles' primary key), and every predicate is
--     0333's pool predicate, written the same way: the place (distance with the 2 km floor, or the
--     chosen countries without the viewer's home country), not the viewer, not hidden, active,
--     age and gender both ways, intentions, verified only, active this week, blocks either way,
--     the viewer's hides, cooldowns either way, the viewer's live Like or Somewhat and second Pass,
--     Incognito's like-back while entitled, a live `discovery` restriction, and deal-breakers.
--     The ranking, Spotlight, shared specs, bands and the 50 limit are the list's, not a filter,
--     and are left out.
--   * A set of ids, not a flag per id: the page is checked in one call and one statement, so the
--     viewer's facts are read once per page.
-- discovery_candidates() is not changed: its body and plan are pinned by change-set-0333.test.ts.
-- change-set-0338.test.ts checks that deck_recheck() over every candidate id returns exactly the
-- pool discovery_candidates() selects (its 0333 body with the 50 limit lifted, test-only), for
-- every viewer, tab and deal-breaker flag; the API's deck-recheck.integration.test.ts pins
-- md5(pg_get_functiondef()) of both functions, so a change to either fails until they are compared
-- again.
--
-- Run notes
--   * Safe to run a second time (CREATE OR REPLACE; the grant is repeated).
--   * REVOKE FROM PUBLIC (0326); EXECUTE to app_api only (the deck's card read), here when the role
--     exists and in roles.sql.
--   * Down: DROP FUNCTION deck_recheck(uuid, text, uuid[], boolean); the API before P-1160 does not
--     call it.

CREATE OR REPLACE FUNCTION deck_recheck(p_viewer uuid, p_tab text, p_ids uuid[],
                                        p_dealbreakers boolean)
RETURNS SETOF uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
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
     AND NOT c.is_hidden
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
END $$;
COMMENT ON FUNCTION deck_recheck(uuid, text, uuid[], boolean) IS 'MOD-07 rule 12 on a cached deck page: the ids of p_ids (at most 50, a deck list; more refused) that pass every exclusion of discovery_candidates() for p_viewer''s tab (for_you or international; others refused), each once. Deal-breakers apply when p_dealbreakers. 0007 actor guard. Migration 0338 (P-1160, TRX-934).';
REVOKE ALL ON FUNCTION deck_recheck(uuid, text, uuid[], boolean) FROM PUBLIC;

-- The member API's deck card read only, for server-held deck lists only; never pass ids from a
-- request (the API's source scan keeps it to one caller).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    GRANT EXECUTE ON FUNCTION deck_recheck(uuid, text, uuid[], boolean) TO app_api;
  END IF;
END $$;
