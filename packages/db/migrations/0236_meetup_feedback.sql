-- 0236 · MOD-13-API-08 (P-0768; TRX-543), as ruled by api-coordinator on 22 Dec 2026. Phase: expand;
-- one function, no table change.
--
-- EV6 "How was it?" and MOD-13 rule 22: feedback is private; `noshow` writes a `no_show` trust
-- signal and `bad` a `didnt_feel_right` signal against the other participant. Nothing wrote
-- `trust_signals` yet, and the member API may only insert into it (0098), so the feedback and its
-- signal are written together by one definer.
--
-- record_meetup_feedback(actor, meetup, feeling):
--   * the 0007 actor guard (`meetup_actor_guard`, 0154);
--   * the meet-up must be one the actor took part in: its creator, or an RSVP `going`. Anything
--     else, or no such meet-up, is 'not found' (P0002), so a non-participant learns nothing;
--   * it must have taken place: accepted, scheduled or completed ('not open' otherwise, 55000), and
--     ended (`ends_at` passed; 'not ended', 55000);
--   * once per member (the primary key; 'already given', 55000);
--   * for a date meet-up, `noshow` and `bad` write one signal against the other member of its
--     conversation, `source_ref` the meet-up, weighted by `trust.signal_weights` (0098; 1 when the
--     key has no number for it). A block between the pair does not stop it. A group meet-up's
--     feedback is stored with no signal: the body names no one (GAP-MOD13-28);
--   * one report never restricts anyone: signals only feed the weighted trust score, and a no-show
--     needs no check-in to corroborate it for now (GAP-MOD13-29).
-- SECURITY DEFINER, search_path pinned, EXECUTE revoked from PUBLIC and granted to the member API
-- only, guarded as CI migrates before the roles exist.
--
-- Safe to run a second time.

CREATE OR REPLACE FUNCTION record_meetup_feedback(p_actor uuid, p_meetup uuid, p_feeling text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  m public.meetups%ROWTYPE;
  v_other uuid;
  v_signal text;
  v_weights jsonb;
  v_weight real;
BEGIN
  PERFORM meetup_actor_guard(p_actor);
  IF p_feeling IS NULL OR p_feeling NOT IN ('great', 'ok', 'noshow', 'bad') THEN
    RAISE EXCEPTION 'invalid' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO m FROM public.meetups WHERE id = p_meetup;
  IF m.id IS NULL
     OR NOT (m.created_by = p_actor
             OR EXISTS (SELECT 1 FROM public.meetup_rsvps r
                         WHERE r.meetup_id = p_meetup AND r.user_id = p_actor
                           AND r.status = 'going')) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF m.status NOT IN ('accepted', 'scheduled', 'completed') THEN
    RAISE EXCEPTION 'not open' USING ERRCODE = '55000';
  END IF;
  IF m.ends_at > now() THEN
    RAISE EXCEPTION 'not ended' USING ERRCODE = '55000';
  END IF;

  INSERT INTO public.meetup_feedback (meetup_id, user_id, feeling)
  VALUES (p_meetup, p_actor, p_feeling::feeling_t)
  ON CONFLICT (meetup_id, user_id) DO NOTHING;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'already given' USING ERRCODE = '55000';
  END IF;

  v_signal := CASE p_feeling WHEN 'noshow' THEN 'no_show' WHEN 'bad' THEN 'didnt_feel_right' END;
  IF v_signal IS NULL OR m.kind <> 'date' THEN
    RETURN;
  END IF;
  SELECT CASE WHEN c.user_a = p_actor THEN c.user_b ELSE c.user_a END INTO v_other
    FROM public.conversations c
   WHERE c.id = m.conversation_id AND p_actor IN (c.user_a, c.user_b);
  IF v_other IS NULL THEN
    RETURN;
  END IF;
  SELECT value INTO v_weights FROM public.remote_config WHERE key = 'trust.signal_weights';
  v_weight := CASE WHEN jsonb_typeof(v_weights -> v_signal) = 'number'
                   THEN (v_weights ->> v_signal)::real ELSE 1 END;
  INSERT INTO public.trust_signals (user_id, signal, weight, source_ref)
  VALUES (v_other, v_signal, v_weight, p_meetup);
END $$;
REVOKE ALL ON FUNCTION record_meetup_feedback(uuid, uuid, text) FROM PUBLIC;
COMMENT ON FUNCTION record_meetup_feedback(uuid, uuid, text) IS
  'POST /v1/meetups/{id}/feedback (MOD-13 rule 22, P-0768, TRX-543): a participant''s private feedback, once, after the end of a meet-up that took place; noshow and bad write a no_show or didnt_feel_right trust signal against the other member of a date meet-up (group: none, GAP-MOD13-28). Definer with the 0007 actor guard. Migration 0236.';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    GRANT EXECUTE ON FUNCTION record_meetup_feedback(uuid, uuid, text) TO app_api;
  END IF;
END $$;
