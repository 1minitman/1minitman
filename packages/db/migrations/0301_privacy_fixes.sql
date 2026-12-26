-- Migration 0301 (P-1032, TRX-808; privacy fixes from the P-1029 survey, ruled by api-coordinator on
-- 25 Dec 2026).
--
-- 1. discovery_candidates() (MOD-07 rule 15): the deck's radius is never below 2 km, the smallest
--    distance band, so being in the deck never says a member is nearer than a band can. Redefined
--    from its latest body (0265), changed in that one place and its comment. Its signature, STABLE
--    SECURITY DEFINER, search_path and REVOKE FROM PUBLIC are as in 0265; CREATE OR REPLACE keeps
--    the grants roles.sql gives (app_api, app_worker).
-- 2. rate_limit_policies `member.location` (PUT /v1/me/location): 20 an hour per member, no
--    lockout, so the saved point cannot be moved often enough to trilaterate other members'
--    distance bands. Columns and style as 0215's `discovery.count`; ON CONFLICT DO NOTHING keeps a
--    value already edited in the console.
-- 3. send_direct_spec() (D11, MOD-08 rules 13, 16, 17): a Direct Spec is also refused when the
--    target is Incognito and has not liked the sender (a live Like or Somewhat of theirs, the
--    predicate discovery_candidates() uses, TRX-040), or is under a live `discovery` restriction
--    (account_restriction_live(), 0194). Both raise the refusal a hidden or blocked target gets,
--    P0002 'unreachable' (the API's 404), so neither can be told apart from an unavailable member.
--    Redefined from its latest body (0089), changed in that one check and its comment; signature,
--    SECURITY DEFINER, search_path and REVOKE FROM PUBLIC as in 0089, so roles.sql's app_api grant
--    survives CREATE OR REPLACE.
-- 4. delete_message() (MOD-08 plan §4.1 DELETE /v1/messages/{id}): also refused when the pair is
--    blocked, the conversation is closed, or the caller has hidden it, with the refusal
--    send_message() (0084) gives in those states: 55000 'not live' (the API's 409
--    `conversation_not_live`), so no `message.deleted` frame goes out. Redefined from its latest
--    body (0087), changed in that one check and its comment; signature, SECURITY DEFINER,
--    search_path and REVOKE FROM PUBLIC as in 0087, so roles.sql's app_api grant survives.
--
-- Safe to run a second time. Down: re-run 0265's definition of discovery_candidates(), 0089's of
-- send_direct_spec() and 0087's of delete_message(); DELETE FROM rate_limit_policies WHERE key =
-- 'member.location'.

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
       -- Incognito: only to members they liked.
       AND (NOT c.incognito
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
COMMENT ON FUNCTION discovery_candidates(uuid, text, integer, boolean) IS 'MOD-07 rule 12''s discovery query for p_viewer''s tab (for_you or international; nearby and new refused, GAP-MOD07-32/33): up to p_limit (at most 50) ranked members (rule 13), as card-safe rows only: rank, user id, Spotlight, shared spec keys (shared_spec_keys), a last-active bucket and a distance band (none when hidden). Deal-breakers apply when p_dealbreakers. 0007 actor guard. Migration 0194 (TRX-404); the international tab skips the viewer''s current home country, migration 0265 (P-0940, TRX-715); the radius is never below 2 km, the smallest band, migration 0301 (P-1032, TRX-808).';
REVOKE ALL ON FUNCTION discovery_candidates(uuid, text, integer, boolean) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 2. rate_limit_policies: member.location
-- ---------------------------------------------------------------------------------------------
INSERT INTO rate_limit_policies (key, scope, max_requests, window_seconds, lockout_seconds, applies_to, description) VALUES
  ('member.location', 'account', 20, 3600, NULL,
   'PUT /v1/me/location',
   'Location saves: 20 an hour per member, so the saved point cannot be moved often enough to trilaterate distance bands (P-1032, TRX-808)')
ON CONFLICT (key) DO NOTHING;

-- ---------------------------------------------------------------------------------------------
-- 3. send_direct_spec(): from 0089
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION send_direct_spec(
  p_sender uuid, p_target uuid, p_note text, p_prompt_answer uuid, p_spam_score real,
  p_filtered boolean, p_week_limit int, p_abroad_limit int, p_expiry_days int)
RETURNS TABLE (o_id uuid, o_conversation_id uuid, o_status dm_status_t, o_is_cross_border boolean,
               o_created_at timestamptz, o_expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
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
  -- One sender at a time (the quota), and one pair at a time (two members writing to each other).
  PERFORM pg_advisory_xact_lock(hashtext('dm.send'), hashtext(p_sender::text));
  PERFORM pg_advisory_xact_lock(hashtext('dm.pair'), hashtext(v_a::text || v_b::text));

  IF p_target = p_sender
     OR NOT EXISTS (SELECT 1 FROM public.users u JOIN public.profiles p ON p.user_id = u.id
                     WHERE u.id = p_target AND u.status = 'active' AND NOT p.is_hidden)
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
END $$;
COMMENT ON FUNCTION send_direct_spec(uuid, uuid, text, uuid, real, boolean, int, int, int) IS
  'D11 Direct Spec (rules 13, 16, 17): the request, its conversation (state request) and both participant rows, with the server-set columns. Definer with the 0007 actor guard. Migration 0089 (P-0452, TRX-264); an Incognito target who has not liked the sender, or one under a live discovery restriction, is unreachable as a hidden or blocked one is, migration 0301 (P-1032, TRX-808).';
REVOKE ALL ON FUNCTION send_direct_spec(uuid, uuid, text, uuid, real, boolean, int, int, int) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 4. delete_message(): from 0087
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION delete_message(p_message uuid, p_user uuid)
RETURNS TABLE (o_deleted boolean, o_conversation_id uuid, o_deleted_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  m messages%ROWTYPE;
  c conversations%ROWTYPE;
  v_other uuid;
  v_now timestamptz := now();
  v_last uuid;
BEGIN
  -- 0007 actor guard (see the header of 0007).
  IF app_current_user_id() IS NOT NULL THEN
    IF p_user IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO m FROM messages WHERE id = p_message;
  IF m.id IS NULL OR m.sender_id IS DISTINCT FROM p_user
     OR NOT EXISTS (SELECT 1 FROM conversation_participants cp
                     WHERE cp.conversation_id = m.conversation_id AND cp.user_id = p_user) THEN
    RAISE EXCEPTION 'not the sender' USING ERRCODE = '42501';
  END IF;
  -- The conversation first, as send_message() locks it: its last message and counts move together.
  SELECT * INTO c FROM conversations WHERE id = m.conversation_id FOR NO KEY UPDATE;
  -- 0301 (P-1032, TRX-808): a blocked pair, a closed conversation or one the caller has hidden
  -- refuses as send_message() (0084) does there, so no message.deleted frame goes out.
  IF c.state = 'closed'
     OR EXISTS (SELECT 1 FROM conversation_participants cp
                 WHERE cp.conversation_id = m.conversation_id AND cp.user_id = p_user
                   AND cp.hidden_at IS NOT NULL)
     OR is_blocked_pair(p_user, CASE WHEN c.user_a = p_user THEN c.user_b ELSE c.user_a END) THEN
    RAISE EXCEPTION 'not live' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO m FROM messages
   WHERE conversation_id = m.conversation_id AND id = m.id AND created_at = m.created_at FOR UPDATE;
  IF m.deleted_at IS NOT NULL THEN
    RETURN QUERY SELECT false, m.conversation_id, m.deleted_at;
    RETURN;
  END IF;
  UPDATE messages SET deleted_at = v_now
   WHERE conversation_id = m.conversation_id AND id = m.id AND created_at = m.created_at;
  SELECT x.id INTO v_last FROM messages x
   WHERE x.conversation_id = m.conversation_id ORDER BY x.created_at DESC, x.id DESC LIMIT 1;
  IF v_last = m.id THEN
    UPDATE conversations SET last_message_preview = NULL WHERE id = m.conversation_id;
  END IF;
  v_other := CASE WHEN c.user_a = p_user THEN c.user_b ELSE c.user_a END;
  -- Unread for the other member: after their read position (or with none yet).
  UPDATE conversation_participants cp SET unread_count = greatest(cp.unread_count - 1, 0)
   WHERE cp.conversation_id = m.conversation_id AND cp.user_id = v_other
     AND (cp.last_read_message_id IS NULL
          OR NOT EXISTS (SELECT 1 FROM messages r
                          WHERE r.conversation_id = m.conversation_id AND r.id = cp.last_read_message_id
                            AND (r.created_at, r.id) >= (m.created_at, m.id)));
  RETURN QUERY SELECT true, m.conversation_id, v_now;
END $$;
COMMENT ON FUNCTION delete_message(uuid, uuid) IS
  'The sender deletes their message (MOD-08 plan §4.1 DELETE /v1/messages/{id}): deleted_at set once (a repeat answers false), the preview cleared when it was the last message, the other member''s unread count lowered when unread. Definer with the 0007 actor guard. Migration 0087 (TRX-262); refused 55000 not live (as send_message()) for a blocked pair, a closed conversation or one the caller hid, migration 0301 (P-1032, TRX-808).';
REVOKE ALL ON FUNCTION delete_message(uuid, uuid) FROM PUBLIC;
