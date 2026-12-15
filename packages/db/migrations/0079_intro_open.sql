-- 0079 · MOD-08-API-03 (P-0446; TRX-247; coordinator 12 Dec 2026): opening the 1-Minute Intro.
--
-- Since 0071 (TRX-243) a member reads `intro_sessions` but writes nothing in it: every member
-- write goes through a definer function. `open_intro()` is the one for `POST /v1/intros/{id}/open`
-- (plan §4.3 rules 1–2), beside `decide_intro()` and `send_intro_message()`:
--   * the 0007 actor guard; a non-participant is refused 42501, as in decide_intro();
--   * `blocked` when either member has blocked the other (the API answers 404, revealing nothing);
--     `already_decided` for a decided intro; `match_ended` when the match is no longer active
--     (unmatched, blocked or ended); `expired` for an expired one, or one still waiting past
--     `expires_at` (the start window); the API maps them to 409 and 410;
--   * the caller's `a_opened_at` / `b_opened_at` is set once (`first_open`);
--   * the timer starts once, when the API reports the other member present (`p_other_present`,
--     from `intro:presence:*`) and both have opened: `status = 'live'`, `started_at`,
--     `duration_s` = `intro.seconds` within the column's 30–300, `ends_at = started_at +
--     duration_s` (none when `untimed`), and `decide_by` = `ends_at` + `intro.decision_window_hours`
--     when not set, the value `intro.expire` (TRX-242) writes, so both writers agree.
-- The EXECUTE grant to app_api is in roles/roles.sql, with the other member functions.
--
-- Run notes
--   * Run `pnpm db:roles` after this file for the grant.
--   * Safe to run a second time (CREATE OR REPLACE).

CREATE OR REPLACE FUNCTION open_intro(p_session uuid, p_user uuid, p_other_present boolean)
RETURNS TABLE (outcome text, first_open boolean, started boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE s intro_sessions%ROWTYPE; v_first boolean := false; v_started boolean := false; v_secs int;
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
    v_secs := least(300, greatest(30, config_int('intro.seconds', 60)));
    UPDATE intro_sessions
       SET status = 'live', started_at = now(), duration_s = v_secs,
           ends_at = CASE WHEN untimed THEN NULL ELSE now() + make_interval(secs => v_secs) END,
           decide_by = CASE WHEN untimed THEN decide_by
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
