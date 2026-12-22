-- 0242 · MOD-13 rule 29 (P-0850; TRX-624), as ruled by api-coordinator on 22 Dec 2026. Phase:
-- expand; functions only, no table change.
--
-- Rule 29: a blocked pair cannot plan or keep a date. 0154 built cancel_meetups_for_pair() for
-- MOD-09's block to call, but nothing called it, so a block never cancelled the pair's open dates.
--
-- DECIDED (api-coordinator, 22 Dec 2026):
--   * The dates are cancelled when the block is finalized (finalize_block(): the worker's deferred
--     close past undo_until, or finalize-first on an unblock from the list), never at block time,
--     so an Undo inside the window cancels nothing.
--   * The reason is 'member_cancelled', never 'unsafe_or_not_allowed': the other member can read
--     their own date, and MOD-09 rule 12 says members never see that they were blocked.
--   * No new notice: both members see the closed chat ("unmatched", rule 12) and the date reading
--     as cancelled on its next read. The live meetup.updated frame stays with GAP-MOD13-11.
--
-- 1. cancel_pair_dates(a, b): internal. The open dates between the two (kind 'date', the pair's
--    conversation, proposed / accepted / new_time_suggested / scheduled, not yet ended) become
--    cancelled (by_kind member, reason member_cancelled); their pending time proposals are
--    declined, live check-ins cancelled and live shares revoked. Group events are never touched.
--    Idempotent: a second call finds nothing open. No member or API role may execute it; it runs
--    only inside the two definers below.
-- 2. finalize_block(block): 0106's body verbatim, plus one call to cancel_pair_dates() in the same
--    transaction as the close, before finalized_at is set.
-- 3. cancel_meetups_for_pair(actor, other): 0154's body, with its cancel moved into
--    cancel_pair_dates(): the reason is now member_cancelled and the dates' live shares are revoked.
--
-- Diff against the latest prior bodies (finalize_block: 0106; cancel_meetups_for_pair: 0154):
--   finalize_block   + PERFORM public.cancel_pair_dates(v_block.blocker_id, v_block.blocked_id);
--                    (signature, return type, definer settings, search_path, guard, lock order and
--                    every other line unchanged)
--   cancel_meetups_for_pair
--                    - the inline UPDATEs of meetups (reason unsafe_or_not_allowed), proposals and
--                      check-ins
--                    + RETURN public.cancel_pair_dates(p_actor, p_other);
--                    (guard, 'invalid' and 'not blocked' refusals unchanged)
-- Grants: as roles.sql keeps them (finalize_block to app_worker; cancel_meetups_for_pair to
-- app_api), re-asserted here, guarded as CI migrates before the roles exist; REVOKE FROM PUBLIC
-- on all three.
--
-- Safe to run a second time.

CREATE OR REPLACE FUNCTION cancel_pair_dates(p_a uuid, p_b uuid)
RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_ids uuid[];
BEGIN
  SELECT coalesce(array_agg(m.id ORDER BY m.id), '{}') INTO v_ids
    FROM public.meetups m JOIN public.conversations c ON c.id = m.conversation_id
   WHERE m.kind = 'date'
     AND c.user_a = LEAST(p_a, p_b) AND c.user_b = GREATEST(p_a, p_b)
     AND m.status IN ('proposed', 'accepted', 'new_time_suggested', 'scheduled')
     AND m.ends_at > now();
  IF cardinality(v_ids) = 0 THEN
    RETURN 0;
  END IF;
  UPDATE public.meetups
     SET status = 'cancelled', cancelled_at = now(), cancelled_by_kind = 'member',
         cancel_reason_code = 'member_cancelled'
   WHERE id = ANY (v_ids);
  UPDATE public.meetup_time_proposals SET status = 'declined'
   WHERE meetup_id = ANY (v_ids) AND status = 'pending';
  UPDATE public.safety_checkins SET status = 'cancelled'
   WHERE meetup_id = ANY (v_ids) AND status IN ('scheduled', 'due', 'snoozed');
  UPDATE public.meetup_shares SET revoked_at = now()
   WHERE meetup_id = ANY (v_ids) AND revoked_at IS NULL;
  RETURN cardinality(v_ids);
END $$;
REVOKE ALL ON FUNCTION cancel_pair_dates(uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION cancel_pair_dates(uuid, uuid) IS
  'Rule 29 (P-0850, TRX-624): the open dates between two members are cancelled (by_kind member, reason member_cancelled, never a block-revealing reason: MOD-09 rule 12); pending proposals declined, live check-ins cancelled, live shares revoked. Group events untouched. Idempotent. Internal: called only by finalize_block() and cancel_meetups_for_pair(); no role may execute it. Migration 0242.';

CREATE OR REPLACE FUNCTION finalize_block(p_block uuid)
RETURNS TABLE (o_match_blocked boolean, o_closed int, o_conversation_ids uuid[], o_blocker uuid,
               o_blocked uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_block public.blocks%ROWTYPE;
  v_match uuid;
  v_conv uuid;
  v_closed int := 0;
  v_ids uuid[] := '{}';
BEGIN
  -- 0007 actor guard; in a member context (through unblock_member()) the actor is the blocker.
  IF app_current_user_id() IS NULL
     AND NOT (pg_has_role(session_user, current_user, 'MEMBER')
              OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  -- Lock order: the block, the match, then each conversation in id order.
  SELECT * INTO v_block FROM public.blocks WHERE id = p_block FOR UPDATE;
  -- 0106: an already finalized block is done.
  IF NOT FOUND OR v_block.unblocked_at IS NOT NULL OR v_block.finalized_at IS NOT NULL
     OR v_block.undo_until > now() THEN
    RETURN QUERY SELECT false, 0, '{}'::uuid[], v_block.blocker_id, v_block.blocked_id;
    RETURN;
  END IF;
  IF app_current_user_id() IS NOT NULL AND app_current_user_id() IS DISTINCT FROM v_block.blocker_id THEN
    RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
  END IF;
  SELECT m.id INTO v_match FROM public.matches m
   WHERE m.user_a = LEAST(v_block.blocker_id, v_block.blocked_id)
     AND m.user_b = GREATEST(v_block.blocker_id, v_block.blocked_id)
     AND m.status = 'active'
   ORDER BY m.id
   LIMIT 1
     FOR UPDATE;
  IF v_match IS NOT NULL THEN
    UPDATE public.matches
       SET status = 'blocked', ended_at = now(), ended_by = v_block.blocker_id, ended_reason = 'block',
           updated_at = now()
     WHERE id = v_match;
  END IF;
  FOR v_conv IN
    SELECT c.id FROM public.conversations c
     WHERE c.user_a = LEAST(v_block.blocker_id, v_block.blocked_id)
       AND c.user_b = GREATEST(v_block.blocker_id, v_block.blocked_id)
       AND c.state <> 'closed'
     ORDER BY c.id
       FOR UPDATE
  LOOP
    IF public.close_conversation_core(v_conv, 'blocked') THEN
      v_closed := v_closed + 1;
      v_ids := v_ids || v_conv; -- 0106
    END IF;
  END LOOP;
  -- 0242 (rule 29, P-0850): the pair's open dates are cancelled with the close, never inside the
  -- undo window (an Undo cancels nothing), as member_cancelled (no block leak, MOD-09 rule 12).
  PERFORM public.cancel_pair_dates(v_block.blocker_id, v_block.blocked_id);
  -- 0106: marked done, with or without anything to close.
  UPDATE public.blocks SET finalized_at = now() WHERE id = p_block;
  RETURN QUERY SELECT v_match IS NOT NULL, v_closed, v_ids, v_block.blocker_id, v_block.blocked_id;
END $$;
REVOKE ALL ON FUNCTION finalize_block(uuid) FROM PUBLIC;
COMMENT ON FUNCTION finalize_block(uuid) IS
  'MOD-09 deferred block effects (TRX-004; 0099, widened by 0106 and 0242): for a live block past undo_until and not yet finalized, blocks the pair''s active match, closes its open conversations as blocked through close_conversation_core() (lock order: block, match, conversations by id) and cancels the pair''s open dates (rule 29, cancel_pair_dates(), member_cancelled), then sets finalized_at. Idempotent: inside the window, after an unblock, or once finalized it does nothing. Returns what it closed and the pair. app_worker only (the blocks.finalize job); members reach it through unblock_member().';

CREATE OR REPLACE FUNCTION cancel_meetups_for_pair(p_actor uuid, p_other uuid)
RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  -- The actor is always one of the pair: no caller cancels two other members' dates.
  PERFORM meetup_actor_guard(p_actor);
  IF p_other IS NULL OR p_other = p_actor THEN
    RAISE EXCEPTION 'invalid' USING ERRCODE = '22023';
  END IF;
  -- Only after a block (review of #549): the reason recorded is the block's, never a member's label.
  IF NOT is_blocked_pair(p_actor, p_other) THEN
    RAISE EXCEPTION 'not blocked' USING ERRCODE = '55000';
  END IF;
  -- 0242 (P-0850): the same cancel as finalize_block(), as member_cancelled, shares revoked too.
  RETURN public.cancel_pair_dates(p_actor, p_other);
END $$;
REVOKE ALL ON FUNCTION cancel_meetups_for_pair(uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION cancel_meetups_for_pair(uuid, uuid) IS
  'Rule 29 (cancelMeetupsForPair): after a block, in the blocker''s request, cancels the open dates between the actor and one other member through cancel_pair_dates() (reason member_cancelled since 0242, so the block never shows; proposals declined, live check-ins cancelled, live shares revoked). The actor guard keeps the actor one of the pair. Definer. Migrations 0154 (TRX-340), 0242 (P-0850).';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_worker') THEN
    GRANT EXECUTE ON FUNCTION finalize_block(uuid) TO app_worker;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    GRANT EXECUTE ON FUNCTION cancel_meetups_for_pair(uuid, uuid) TO app_api;
  END IF;
END $$;
