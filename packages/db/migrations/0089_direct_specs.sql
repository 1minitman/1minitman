-- 0089 · MOD-08-API-08 (P-0452; TRX-264; GAP-MOD08-22 DM part, GAP-MOD08-32): Direct Specs and DM
-- requests, as ruled by api-coordinator on 12 Dec 2026. Phase: expand; functions only.
--
-- 0074 bounds a member INSERT on dm_requests to its defaults, and the member API inserts no
-- conversation or participant row, so a Direct Spec and the answers to it are written here, as
-- definer, each with the 0007 actor guard (a member context must name the member acting; with no
-- member context only a login with BYPASSRLS or the owner may call), search_path pinned, EXECUTE
-- for app_api only (roles.sql). The server-set columns of dm_requests (status, spam_score,
-- is_cross_border, expires_at) are written only by these functions.
--
-- 1. send_direct_spec(sender, target, note, prompt_answer, spam_score, filtered, week_limit,
--    abroad_limit, expiry_days): D11, rules 13, 16 and 17. Under a lock per sender and one per
--    pair:
--      * the target must be reachable: an active member whose profile is not hidden, not the
--        sender, with no block either way; otherwise P0002 'unreachable' (the API's 404: a block is
--        never told apart from a hidden or missing profile);
--      * a restriction scoped to direct_specs refuses: 42501 'restricted';
--      * one live thread per pair and one pending request per sender and recipient
--        (uq_conv_live_pair, uq_dm_pending_pair): 23505 'conversation exists';
--      * the week's quota: Direct Specs sent since Monday 00:00 UTC (the ISO week in UTC,
--        coordinator) at week_limit or above: 53400 'week limit', DETAIL the count (null limit:
--        none);
--      * across borders (the two members' countries differ) in the first 7 days of the sender's
--        Gold plan (from the latest role_history change to plan gold): cross-border Direct Specs
--        since then at abroad_limit or above: 53400 'abroad limit', DETAIL the count;
--      * a prompt answer replied to belongs to the target, is approved and not removed: else
--        22023 'prompt answer not found'.
--    It writes the conversation (kind direct_spec, state request), both participant rows (no
--    slot) and the request: status filtered when the API says so (GAP-MOD08-32: no spam scorer
--    yet, so the API passes pending and a null score), is_cross_border, and expires_at from
--    dm_request.expiry_days. Returns the request.
-- 2. accept_dm_request(request, member, slot_limit): H7/H8, rule 18. Only the recipient; a request
--    pending or filtered (H7's Filtered list has Accept too), not past expires_at and between a
--    pair with no block; otherwise 55000 'not pending' (a block answers as not pending). Takes the
--    accepter's slot through acquire_conversation_slot() (53400 'conversation limit'), opens the
--    conversation (opened_via dm_accepted) and marks the request accepted. Returns the
--    conversation.
-- 3. decline_dm_request(request, member): H7. Only the recipient, the same states; the request is
--    declined and the conversation closed 'declined'.
--    Accept and decline give P0002 'not found' when the request is not the member's to answer.
--
-- 4. No member insert remains (reviewer, #456): 0074's dm_requests_send policy is dropped here and
--    roles.sql no longer grants app_api INSERT on dm_requests, so a request cannot be written into
--    a conversation the pair shares (closed, or across a block) past send_direct_spec()'s checks.
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: EXECUTE is granted there.
--   * Every statement is safe to run a second time.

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
     OR public.is_blocked_pair(p_sender, p_target) THEN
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
  'D11 Direct Spec (rules 13, 16, 17): the request, its conversation (state request) and both participant rows, with the server-set columns. Definer with the 0007 actor guard. Migration 0089 (P-0452, TRX-264).';

CREATE OR REPLACE FUNCTION accept_dm_request(p_request uuid, p_user uuid, p_slot_limit int)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_req public.dm_requests%ROWTYPE;
BEGIN
  -- 0007 actor guard.
  IF app_current_user_id() IS NOT NULL THEN
    IF p_user IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_req FROM public.dm_requests WHERE id = p_request FOR UPDATE;
  IF NOT FOUND OR v_req.recipient_id IS DISTINCT FROM p_user THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_req.status NOT IN ('pending', 'filtered') OR v_req.expires_at <= now()
     OR public.is_blocked_pair(v_req.sender_id, v_req.recipient_id) THEN
    RAISE EXCEPTION 'not pending' USING ERRCODE = '55000';
  END IF;
  PERFORM public.acquire_conversation_slot(v_req.conversation_id, p_user, p_slot_limit);
  UPDATE public.conversations SET state = 'open', opened_via = 'dm_accepted', updated_at = now()
   WHERE id = v_req.conversation_id AND state = 'request';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not pending' USING ERRCODE = '55000';
  END IF;
  UPDATE public.dm_requests SET status = 'accepted', responded_at = now() WHERE id = p_request;
  RETURN v_req.conversation_id;
END $$;
COMMENT ON FUNCTION accept_dm_request(uuid, uuid, int) IS
  'H7/H8 accept (rule 18): the recipient opens the conversation (opened_via dm_accepted) and takes a slot through acquire_conversation_slot(). Pending or filtered only; a block answers as not pending. Definer with the 0007 actor guard. Migration 0089 (P-0452, TRX-264).';

CREATE OR REPLACE FUNCTION decline_dm_request(p_request uuid, p_user uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_req public.dm_requests%ROWTYPE;
BEGIN
  -- 0007 actor guard.
  IF app_current_user_id() IS NOT NULL THEN
    IF p_user IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_req FROM public.dm_requests WHERE id = p_request FOR UPDATE;
  IF NOT FOUND OR v_req.recipient_id IS DISTINCT FROM p_user THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_req.status NOT IN ('pending', 'filtered') OR v_req.expires_at <= now()
     OR public.is_blocked_pair(v_req.sender_id, v_req.recipient_id) THEN
    RAISE EXCEPTION 'not pending' USING ERRCODE = '55000';
  END IF;
  UPDATE public.dm_requests SET status = 'declined', responded_at = now() WHERE id = p_request;
  UPDATE public.conversations
     SET state = 'closed', closed_at = now(), closed_reason = 'declined', updated_at = now()
   WHERE id = v_req.conversation_id AND state <> 'closed';
  RETURN v_req.conversation_id;
END $$;
COMMENT ON FUNCTION decline_dm_request(uuid, uuid) IS
  'H7 decline: the recipient declines; the conversation closes declined. Pending or filtered only; a block answers as not pending. Definer with the 0007 actor guard. Migration 0089 (P-0452, TRX-264).';

DROP POLICY IF EXISTS dm_requests_send ON dm_requests;

REVOKE ALL ON FUNCTION send_direct_spec(uuid, uuid, text, uuid, real, boolean, int, int, int) FROM PUBLIC;
REVOKE ALL ON FUNCTION accept_dm_request(uuid, uuid, int) FROM PUBLIC;
REVOKE ALL ON FUNCTION decline_dm_request(uuid, uuid) FROM PUBLIC;
