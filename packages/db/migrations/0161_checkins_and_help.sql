-- 0161 · MOD-13-API-04 (P-0563; TRX-348; MOD-13 plan §4.1, §4.3 rules 9–12; api-coordinator
-- 15 Dec 2026). Phase: expand.
-- Check-ins and "I need help". Every write is a definer with the 0007 actor guard; every length
-- comes from its 0007 key, never a literal: `checkin.response_minutes` (the answer window, 5–60;
-- ck_checkins_respond_by allows up to 60), `checkin.snooze_minutes` and `checkin.max_snoozes`
-- (GAP-MOD13-02, settled by 0007); the second argument of config_int() is only its fallback when
-- a key is missing. No location is taken or written (GAP-MOD13-03 is open): an
-- escalation names the member, the meet-up and the check-in only.
--
-- 1. trg_meetups_checkins (rule 9): when a date becomes `accepted`, or an accepted date's time
--    moves, each participant of its chat has a check-in due at `ends_at`, answerable for
--    `checkin.response_minutes`. A live check-in (scheduled, due or snoozed) moves with the time and
--    starts over (no snoozes counted, unanswered); an answered or escalated one is left as it is.
--    A cancel already sets them `cancelled` (0154). Both participants get one (the plan's
--    recommendation under GAP-MOD13-03, which the coordinator follows).
-- 2. answer_checkin() (rules 10, 12): the member's own live check-in, once: `ok` closes it once it
--    is due (never before the meet-up's end, which would switch it off in advance);
--    `need_help` marks it `escalated` and raises a `need_help` escalation at once. After the alert
--    an answer is still taken (the desk sees it). Refused once answered or cancelled.
-- 3. snooze_checkin() (rule 10): before `respond_by` and never once alerted, moves `due_at` by
--    `checkin.snooze_minutes` and `respond_by` after it, up to `checkin.max_snoozes`.
-- 4. raise_escalation(): POST /v1/safety/help and the `raiseEscalation` service (MOD-09, MOD-14).
--    From the member API only for the member themself (the actor guard); the admin and worker
--    logins are the service callers. A repeated `client_id` returns the same escalation; while the
--    member has an open escalation of that kind for that meet-up (or none), a new call is merged
--    into it (0141: help is never refused). A meet-up or check-in it names must be the member's.
--    `safety_escalations.client_id` is added for the first rule.
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: the EXECUTE grants are there.
--   * Every statement is safe to run a second time.

ALTER TABLE safety_escalations ADD COLUMN IF NOT EXISTS client_id uuid;
CREATE UNIQUE INDEX IF NOT EXISTS uq_escalations_client
  ON safety_escalations (user_id, client_id) WHERE client_id IS NOT NULL;
COMMENT ON COLUMN safety_escalations.client_id IS
  'The member''s idempotency key of POST /v1/safety/help (P-0563, TRX-348): one escalation per (user_id, client_id).';

-- The answer window, from its key (0007 bounds it to 5–60 minutes).
CREATE OR REPLACE FUNCTION checkin_response_window() RETURNS interval
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT make_interval(mins => config_int('checkin.response_minutes', 15));
$$;
REVOKE ALL ON FUNCTION checkin_response_window() FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 1. Check-ins on accept (rule 9)
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION meetup_checkins_sync() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.kind <> 'date' OR NEW.status <> 'accepted' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'accepted' AND OLD.ends_at = NEW.ends_at THEN
    RETURN NEW;
  END IF;
  INSERT INTO safety_checkins (meetup_id, user_id, due_at, respond_by)
  SELECT NEW.id, p.user_id, NEW.ends_at, NEW.ends_at + checkin_response_window()
    FROM conversation_participants p
   WHERE p.conversation_id = NEW.conversation_id
  ON CONFLICT (meetup_id, user_id) DO UPDATE
    SET due_at = EXCLUDED.due_at, respond_by = EXCLUDED.respond_by, status = 'scheduled',
        snooze_count = 0, responded_at = NULL, response = NULL
   WHERE safety_checkins.status IN ('scheduled', 'due', 'snoozed');
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION meetup_checkins_sync() FROM PUBLIC;
DROP TRIGGER IF EXISTS trg_meetups_checkins ON meetups;
CREATE TRIGGER trg_meetups_checkins AFTER INSERT OR UPDATE OF status, starts_at, ends_at ON meetups
  FOR EACH ROW EXECUTE FUNCTION meetup_checkins_sync();

-- A meet-up the member takes part in, whatever any block says since: its creator, a date's
-- participant or RSVP holder, or (rule 19's read aside) a group event's member who holds a check-in
-- or an RSVP for it. Only raise_escalation() uses it, to tie an escalation to its meet-up.
CREATE OR REPLACE FUNCTION meetup_part_of(p_meetup uuid, p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.meetups m
     WHERE m.id = p_meetup
       AND (m.created_by = p_user
            OR EXISTS (SELECT 1 FROM public.meetup_rsvps r WHERE r.meetup_id = m.id AND r.user_id = p_user)
            OR EXISTS (SELECT 1 FROM public.safety_checkins c WHERE c.meetup_id = m.id AND c.user_id = p_user)
            OR (m.kind = 'date' AND EXISTS (
                  SELECT 1 FROM public.conversation_participants p
                   WHERE p.conversation_id = m.conversation_id AND p.user_id = p_user))));
$$;
REVOKE ALL ON FUNCTION meetup_part_of(uuid, uuid) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 4. raise_escalation() (first: answer_checkin() calls it)
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION raise_escalation(p_user uuid, p_kind escalation_kind_t, p_report uuid,
                                            p_meetup uuid, p_checkin uuid, p_client uuid)
RETURNS TABLE (o_id uuid, o_public_ref text, o_status text, o_created boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  e safety_escalations%ROWTYPE;
BEGIN
  PERFORM meetup_actor_guard(p_user);
  IF p_kind IS NULL THEN
    RAISE EXCEPTION 'invalid' USING ERRCODE = '22023';
  END IF;
  -- What it names must be the member's own: a meet-up they take part in. A block does not take
  -- that away (review of #555): after a bad date the other person often blocks, and the member
  -- must still be able to ask for help, and a missed check-in must still reach the desk.
  IF p_meetup IS NOT NULL AND NOT meetup_part_of(p_meetup, p_user) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF p_checkin IS NOT NULL AND NOT EXISTS (SELECT 1 FROM safety_checkins c
                                            WHERE c.id = p_checkin AND c.user_id = p_user) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  -- One escalation per client id (a retried request).
  IF p_client IS NOT NULL THEN
    SELECT * INTO e FROM safety_escalations WHERE user_id = p_user AND client_id = p_client;
    IF e.id IS NOT NULL THEN
      RETURN QUERY SELECT e.id, e.public_ref, e.status, false;
      RETURN;
    END IF;
  END IF;
  -- Merged into the member's open escalation of this kind and meet-up (0141: never refused).
  SELECT * INTO e FROM safety_escalations x
   WHERE x.user_id = p_user AND x.kind = p_kind AND x.meetup_id IS NOT DISTINCT FROM p_meetup
     AND x.status IN ('open', 'acknowledged', 'contacted_member', 'contacted_authorities')
   ORDER BY x.created_at DESC LIMIT 1
   FOR UPDATE;
  IF e.id IS NOT NULL THEN
    UPDATE safety_escalations SET checkin_id = coalesce(checkin_id, p_checkin) WHERE id = e.id;
    RETURN QUERY SELECT e.id, e.public_ref, e.status, false;
    RETURN;
  END IF;
  INSERT INTO safety_escalations (user_id, kind, report_id, meetup_id, checkin_id, client_id)
  VALUES (p_user, p_kind, p_report, p_meetup, p_checkin, p_client)
  ON CONFLICT (user_id, client_id) WHERE client_id IS NOT NULL DO NOTHING
  RETURNING * INTO e;
  IF e.id IS NULL THEN
    -- A concurrent call with the same client id won.
    SELECT * INTO e FROM safety_escalations WHERE user_id = p_user AND client_id = p_client;
    RETURN QUERY SELECT e.id, e.public_ref, e.status, false;
    RETURN;
  END IF;
  RETURN QUERY SELECT e.id, e.public_ref, e.status, true;
END $$;
COMMENT ON FUNCTION raise_escalation(uuid, escalation_kind_t, uuid, uuid, uuid, uuid) IS
  'POST /v1/safety/help and raiseEscalation() (MOD-13 plan §2; rules 11, 12): an escalation for the member (from the member API only their own; the admin and worker logins are the service callers). A repeated client id returns the same row; an open escalation of the same kind and meet-up takes the new call (0141: help is never refused). No location. Definer with the 0007 actor guard. Migration 0161 (TRX-348).';
REVOKE ALL ON FUNCTION raise_escalation(uuid, escalation_kind_t, uuid, uuid, uuid, uuid) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 2. answer_checkin()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION answer_checkin(p_actor uuid, p_meetup uuid, p_response text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  c safety_checkins%ROWTYPE;
BEGIN
  PERFORM meetup_actor_guard(p_actor);
  IF p_response IS NULL OR p_response NOT IN ('ok', 'need_help') THEN
    RAISE EXCEPTION 'invalid' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO c FROM safety_checkins
   WHERE meetup_id = p_meetup AND user_id = p_actor FOR UPDATE;
  IF c.id IS NULL THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF c.status IN ('ok', 'cancelled') OR c.responded_at IS NOT NULL THEN
    RAISE EXCEPTION 'not open' USING ERRCODE = '55000';
  END IF;
  -- An all-clear only once the check-in is due: before the meet-up's end it would switch the
  -- check-in off in advance (review of #552). Help is taken at any time (rule 12).
  IF p_response = 'ok' AND c.due_at > now() THEN
    RAISE EXCEPTION 'not due' USING ERRCODE = '55000';
  END IF;
  UPDATE safety_checkins
     SET status = CASE WHEN p_response = 'ok' THEN 'ok' ELSE 'escalated' END::checkin_status_t,
         response = p_response, responded_at = now()
   WHERE id = c.id;
  IF p_response = 'need_help' THEN
    -- Rule 12: at once, without waiting for respond_by.
    PERFORM raise_escalation(p_actor, 'need_help', NULL, p_meetup, c.id, NULL);
  END IF;
  RETURN c.id;
END $$;
COMMENT ON FUNCTION answer_checkin(uuid, uuid, text) IS
  'POST /v1/meetups/{id}/checkin (rules 10, 12): the member''s own check-in, answered once: ok closes it; need_help marks it escalated and raises a need_help escalation at once. Taken after the alert too; refused once answered or cancelled. Definer with the 0007 actor guard. Migration 0161 (TRX-348).';
REVOKE ALL ON FUNCTION answer_checkin(uuid, uuid, text) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 3. snooze_checkin()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION snooze_checkin(p_actor uuid, p_meetup uuid)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  c safety_checkins%ROWTYPE;
  v_due timestamptz;
BEGIN
  PERFORM meetup_actor_guard(p_actor);
  SELECT * INTO c FROM safety_checkins
   WHERE meetup_id = p_meetup AND user_id = p_actor FOR UPDATE;
  IF c.id IS NULL THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF c.status NOT IN ('scheduled', 'due', 'snoozed') OR c.responded_at IS NOT NULL
     OR c.respond_by < now() THEN
    RAISE EXCEPTION 'not open' USING ERRCODE = '55000';
  END IF;
  IF c.snooze_count >= least(config_int('checkin.max_snoozes', 6), 6) THEN
    RAISE EXCEPTION 'snooze limit' USING ERRCODE = '55000';
  END IF;
  v_due := c.due_at + make_interval(mins => config_int('checkin.snooze_minutes', 60));
  UPDATE safety_checkins
     SET due_at = v_due, respond_by = v_due + checkin_response_window(), status = 'snoozed',
         snooze_count = snooze_count + 1
   WHERE id = c.id;
  RETURN c.id;
END $$;
COMMENT ON FUNCTION snooze_checkin(uuid, uuid) IS
  'POST /v1/meetups/{id}/checkin/snooze (rule 10): the member''s own live check-in, before respond_by and never once alerted, moves by checkin.snooze_minutes, up to checkin.max_snoozes (ceiling 6). Definer with the 0007 actor guard. Migration 0161 (TRX-348).';
REVOKE ALL ON FUNCTION snooze_checkin(uuid, uuid) FROM PUBLIC;
