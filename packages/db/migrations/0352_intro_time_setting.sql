-- 0352 · P-1276 (TRX-1050; coordinator 30 Dec 2026): more time for the 1-Minute Intro (STD-03
-- section 7.4 rule 7; G6). Closes the open DECISION of GAP-MOD08-04: the setting that makes an
-- intro untimed is the member's own `user_settings.intro_time`, set in D17's Accessibility section.
--
--   * `intro_time_t`: `standard` (the default), `extended` or `untimed`.
--   * `user_settings.intro_time`, default `standard`; read and written through `/v1/me/settings`.
--   * `intro.extended_seconds` (new, 120, admin-tunable within 30–300, A24's intro group): the
--     length of an extended intro.
--   * `open_intro()` (0079) decides the length once, when the minute starts: either member
--     `untimed` makes the intro untimed (no `ends_at`); else either member `extended` gives it
--     `intro.extended_seconds`; else `intro.seconds`, as before. Both members see the same intro.
--     Nothing tells the other member why (coordinator: no explanation, so nothing names a setting).
--     The rest of 0079 is unchanged.
--
-- Run notes
--   * Run `pnpm db:roles` after this file (the function keeps its existing grant).
--   * Run `pnpm db:config-keys` and `pnpm db:migrations-manifest` after it (generated files).
--   * Merges after 0351 (P-1292).

-- 1 ------------------------------------------------------------------------------------------
CREATE TYPE intro_time_t AS ENUM ('standard', 'extended', 'untimed');

ALTER TABLE user_settings
  ADD COLUMN intro_time intro_time_t NOT NULL DEFAULT 'standard';

COMMENT ON COLUMN user_settings.intro_time IS
  'P-1276 (TRX-1050): the 1-Minute Intro length this member needs (D17 Accessibility): standard, extended (intro.extended_seconds) or untimed. Either member''s choice applies to the intro, with no explanation to the other.';

-- 2 ------------------------------------------------------------------------------------------
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('intro.extended_seconds', '120', 'int',
   'Length of a 1-Minute Intro when either member chose more time (D17 Accessibility)',
   false, 'TRX-1050; P-1276; STD-03 section 7.4 rule 7', 30, 300, 'seconds', 'intro')
ON CONFLICT (key) DO NOTHING;

-- 3 ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION open_intro(p_session uuid, p_user uuid, p_other_present boolean)
RETURNS TABLE (outcome text, first_open boolean, started boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE s intro_sessions%ROWTYPE; v_first boolean := false; v_started boolean := false; v_secs int;
        v_untimed boolean; v_extended boolean;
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
  SELECT * INTO s FROM intro_sessions WHERE id = p_session FOR UPDATE;
  IF NOT FOUND OR p_user NOT IN (s.user_a, s.user_b) THEN
    RAISE EXCEPTION 'not a participant' USING ERRCODE = '42501';
  END IF;
  -- An intro belongs to a live match between two members who have not blocked each other: after
  -- an unmatch or a block it cannot be opened (rule 20).
  IF is_blocked_pair(s.user_a, s.user_b) THEN
    RETURN QUERY SELECT 'blocked'::text, false, false;
    RETURN;
  END IF;
  IF s.status = 'decided' THEN
    RETURN QUERY SELECT 'already_decided'::text, false, false;
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM matches m WHERE m.id = s.match_id AND m.status = 'active') THEN
    RETURN QUERY SELECT 'match_ended'::text, false, false;
    RETURN;
  END IF;
  IF s.status = 'expired' OR (s.status = 'waiting' AND s.expires_at <= now()) THEN
    RETURN QUERY SELECT 'expired'::text, false, false;
    RETURN;
  END IF;
  IF p_user = s.user_a AND s.a_opened_at IS NULL THEN
    UPDATE intro_sessions SET a_opened_at = now(), updated_at = now() WHERE id = p_session
    RETURNING * INTO s;
    v_first := true;
  ELSIF p_user = s.user_b AND s.b_opened_at IS NULL THEN
    UPDATE intro_sessions SET b_opened_at = now(), updated_at = now() WHERE id = p_session
    RETURNING * INTO s;
    v_first := true;
  END IF;
  IF p_other_present AND s.status = 'waiting' AND s.started_at IS NULL
     AND s.a_opened_at IS NOT NULL AND s.b_opened_at IS NOT NULL THEN
    -- P-1276: the members' own choice of intro length (a missing settings row is `standard`).
    -- An intro already marked untimed stays so.
    SELECT coalesce(bool_or(us.intro_time = 'untimed'), false) OR s.untimed,
           coalesce(bool_or(us.intro_time = 'extended'), false)
      INTO v_untimed, v_extended
      FROM user_settings us WHERE us.user_id IN (s.user_a, s.user_b);
    v_secs := least(300, greatest(30, CASE WHEN v_extended
                                           THEN config_int('intro.extended_seconds', 120)
                                           ELSE config_int('intro.seconds', 60) END));
    UPDATE intro_sessions
       SET status = 'live', started_at = now(), duration_s = v_secs, untimed = v_untimed,
           ends_at = CASE WHEN v_untimed THEN NULL ELSE now() + make_interval(secs => v_secs) END,
           decide_by = CASE WHEN v_untimed THEN decide_by
                            ELSE coalesce(decide_by, now() + make_interval(secs => v_secs)
                                          + make_interval(hours => config_int('intro.decision_window_hours', 24)))
                       END,
           updated_at = now()
     WHERE id = p_session;
    v_started := true;
  END IF;
  RETURN QUERY SELECT 'ok'::text, v_first, v_started;
END $$;
REVOKE ALL ON FUNCTION open_intro(uuid, uuid, boolean) FROM PUBLIC;
