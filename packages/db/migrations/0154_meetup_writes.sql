-- 0154 · MOD-13-API-03 (P-0555; TRX-340; MOD-13 plan §4.1, §4.3 rules 2–8 and 29; api-coordinator
-- 15 Dec 2026). Phase: expand.
-- The member write paths of meet-ups. 0142 gave members row security for reads and no write
-- policy: every write goes through these definers, in the member's request, with the 0007 actor
-- guard (the actor is the member set for the transaction, or a staff or worker login).
--
-- 1. create_meetup(): a date or a group event at an active venue (rule 1), `ends_at` defaulting to
--    `starts_at` plus `meetup.default_duration_minutes` and after it (rule 4), never in the past.
--    A date (rules 2, 3, 5): the actor is a participant of the conversation, which is locked and
--    re-checked as send_message() (0084) does: open (not a request, read-only or closed), the
--    actor's row neither read-only nor hidden, and not a blocked pair (rule 29); one open invite
--    per conversation; a first message of the actor takes a conversation slot as a send does. It
--    starts `proposed` with `invite_expires_at` from `meetup.invite_expiry_hours`, the other person
--    `invited`, and posts the `date_invite` message in the chat: the meet-up's id only (no body,
--    no location); the card reads the meet-up's time and venue through 0142. A group event
--    (rules 2, 3, 8): the group is active and the actor its owner or an admin-role member, both
--    active; `scheduled`, `verified_only` unless said, capacity on group events only; the creator
--    `going`.
-- 2. respond_meetup(): going, maybe (group events only) or declined, and the device-calendar flag
--    (rule 7). A date's invitee answers; going accepts the date, or, while a new time is suggested,
--    accepts the other person's pending proposal: the meet-up moves to it (same length) and the
--    other proposals are superseded (rule 6). Declining a date cancels it (a declined invite ends
--    it). An unanswered invite past `invite_expires_at` is expired. A group event's active member
--    answers under its join rule (rule 8): `verified_only` needs a verified member, `approve` makes
--    a going answer `pending_approval`, and capacity counts `going` only (full: refused).
-- 3. propose_meetup_time(): either person of a date suggests a future time; earlier pending
--    proposals are superseded and the meet-up is `new_time_suggested` (rule 6).
-- 4. cancel_meetup(): the creator or the other person of a date; the creator, or the group's owner
--    or an admin-role member, of a group event. Live check-ins become `cancelled` (rule 9). Safe to
--    repeat; refused after the end.
-- 5. cancel_meetups_for_pair(): rule 29, for MOD-09's block in the blocker's request, after the
--    block: the open dates between the actor and one other member are cancelled. The actor is
--    always one of the pair (the guard), so no caller can cancel two other members' dates, and the
--    pair must be blocked, so no member can label their own dates unsafe.
-- Answering and re-timing a date re-check its chat as create does (meetup_date_live()): a closed,
-- read-only or hidden chat, or a blocked pair, takes no answer or new time; a cancel is always
-- allowed.
-- Errors: SQLSTATE and message pairs the member API maps (packages/db `meetups.ts`).
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: the EXECUTE grants are there.
--   * Every statement is safe to run a second time.

-- The 0007 actor guard: the member set for the transaction must be the actor; without one, only a
-- login the caller is a member of or a BYPASSRLS login (staff, worker) may act.
CREATE OR REPLACE FUNCTION meetup_actor_guard(p_actor uuid) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'actor required' USING ERRCODE = '42501';
  END IF;
  IF app_current_user_id() IS NOT NULL THEN
    IF p_actor IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g
                         WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
END $$;
REVOKE ALL ON FUNCTION meetup_actor_guard(uuid) FROM PUBLIC;

-- Whether p_actor may see the meet-up: 0150's meetup_visible() for a given member (the definers
-- run as the owner, so they cannot rely on the policies).
CREATE OR REPLACE FUNCTION meetup_visible_to(p_meetup uuid, p_actor uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.meetups m
     WHERE m.id = p_meetup
       AND (m.created_by = p_actor OR NOT public.is_blocked_pair(m.created_by, p_actor))
       AND (m.created_by = p_actor
            OR (m.kind = 'date' AND (
                  EXISTS (SELECT 1 FROM public.meetup_rsvps r
                           WHERE r.meetup_id = m.id AND r.user_id = p_actor)
                  OR EXISTS (SELECT 1 FROM public.conversation_participants p
                              WHERE p.conversation_id = m.conversation_id AND p.user_id = p_actor)))
            OR (m.kind = 'group' AND EXISTS (
                  SELECT 1 FROM public.group_members g
                   WHERE g.group_id = m.group_id AND g.user_id = p_actor AND g.status = 'active'))));
$$;
REVOKE ALL ON FUNCTION meetup_visible_to(uuid, uuid) FROM PUBLIC;

-- A date's chat is still live for the actor, as send_message() checks it: the conversation open
-- (not a request, read-only or closed: an unmatch, a decline or a block closes it), the actor's
-- row neither read-only nor hidden, and not a blocked pair. Answering or re-timing a date needs it;
-- cancelling does not (a cancel is always safe).
CREATE OR REPLACE FUNCTION meetup_date_live(p_conversation uuid, p_actor uuid) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
DECLARE
  c conversations%ROWTYPE;
  cp conversation_participants%ROWTYPE;
BEGIN
  SELECT * INTO c FROM conversations WHERE id = p_conversation;
  SELECT * INTO cp FROM conversation_participants
   WHERE conversation_id = p_conversation AND user_id = p_actor;
  IF c.id IS NULL OR cp.user_id IS NULL THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF is_blocked_pair(c.user_a, c.user_b) THEN
    RAISE EXCEPTION 'blocked' USING ERRCODE = '42501';
  END IF;
  IF c.state <> 'open' OR cp.read_only_reason IS NOT NULL OR cp.hidden_at IS NOT NULL THEN
    RAISE EXCEPTION 'not live' USING ERRCODE = '55000';
  END IF;
END $$;
REVOKE ALL ON FUNCTION meetup_date_live(uuid, uuid) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 1. create_meetup()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION create_meetup(p_actor uuid, p_kind meetup_kind_t, p_title text,
                                         p_cost_note text, p_venue uuid, p_starts_at timestamptz,
                                         p_ends_at timestamptz, p_conversation uuid, p_group uuid,
                                         p_capacity int, p_join_rule meetup_join_rule_t,
                                         p_share_with_trusted boolean, p_slot_limit int)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_id uuid;
  v_ends timestamptz;
  c conversations%ROWTYPE;
  cp conversation_participants%ROWTYPE;
  v_other uuid;
  v_created timestamptz;
BEGIN
  PERFORM meetup_actor_guard(p_actor);
  IF p_kind IS NULL OR p_starts_at IS NULL OR p_title IS NULL OR p_venue IS NULL THEN
    RAISE EXCEPTION 'invalid' USING ERRCODE = '22023';
  END IF;
  -- Rule 2: a date names its conversation, a group event its group; capacity on group events only.
  IF (p_kind = 'date') <> (p_conversation IS NOT NULL AND p_group IS NULL)
     OR (p_kind = 'group') <> (p_group IS NOT NULL AND p_conversation IS NULL)
     OR (p_kind = 'date' AND (p_capacity IS NOT NULL OR p_join_rule IS NOT NULL)) THEN
    RAISE EXCEPTION 'invalid' USING ERRCODE = '22023';
  END IF;
  -- Rule 1: an active venue.
  IF NOT EXISTS (SELECT 1 FROM venues v WHERE v.id = p_venue AND v.is_active) THEN
    RAISE EXCEPTION 'venue not usable' USING ERRCODE = '22023';
  END IF;
  -- Rule 4.
  v_ends := coalesce(p_ends_at,
                     p_starts_at + make_interval(mins => config_int('meetup.default_duration_minutes', 120)));
  IF p_starts_at <= now() THEN
    RAISE EXCEPTION 'time in the past' USING ERRCODE = '22023';
  END IF;
  IF v_ends <= p_starts_at THEN
    RAISE EXCEPTION 'ends before it starts' USING ERRCODE = '22023';
  END IF;

  IF p_kind = 'date' THEN
    -- Rule 3, as send_message(): the conversation locked and re-checked.
    SELECT * INTO c FROM conversations WHERE id = p_conversation FOR NO KEY UPDATE;
    SELECT * INTO cp FROM conversation_participants
     WHERE conversation_id = p_conversation AND user_id = p_actor;
    IF c.id IS NULL OR cp.user_id IS NULL THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
    END IF;
    v_other := CASE WHEN c.user_a = p_actor THEN c.user_b ELSE c.user_a END;
    IF is_blocked_pair(p_actor, v_other) THEN
      RAISE EXCEPTION 'blocked' USING ERRCODE = '42501';
    END IF;
    IF c.state <> 'open' OR cp.read_only_reason IS NOT NULL OR cp.hidden_at IS NOT NULL THEN
      RAISE EXCEPTION 'not live' USING ERRCODE = '55000';
    END IF;
    -- One open invite per conversation.
    IF EXISTS (SELECT 1 FROM meetups m
                WHERE m.conversation_id = p_conversation
                  AND m.status IN ('proposed', 'new_time_suggested')
                  AND (m.invite_expires_at IS NULL OR m.invite_expires_at > now())) THEN
      RAISE EXCEPTION 'open invite' USING ERRCODE = '55000';
    END IF;
    -- A first message of the actor in this chat takes a slot, as a send does (MOD-08 rule 13).
    IF NOT cp.holds_slot THEN
      IF EXISTS (SELECT 1 FROM account_restrictions r
                  WHERE r.user_id = p_actor AND r.lifted_at IS NULL AND r.starts_at <= now()
                    AND (r.ends_at IS NULL OR r.ends_at > now())
                    AND 'new_conversations' = ANY (r.scope)) THEN
        RAISE EXCEPTION 'restricted' USING ERRCODE = '42501';
      END IF;
      PERFORM acquire_conversation_slot(p_conversation, p_actor, p_slot_limit);
    END IF;

    INSERT INTO meetups (kind, title, cost_note, created_by, conversation_id, venue_id, starts_at,
                         ends_at, status, share_with_trusted, invite_expires_at)
    VALUES ('date', p_title, p_cost_note, p_actor, p_conversation, p_venue, p_starts_at, v_ends,
            'proposed', coalesce(p_share_with_trusted, true),
            now() + make_interval(hours => config_int('meetup.invite_expiry_hours', 48)))
    RETURNING id INTO v_id;
    INSERT INTO meetup_rsvps (meetup_id, user_id, status) VALUES (v_id, v_other, 'invited');
    -- Rule 5: the chat card. The meet-up's id only; its time and venue are read through 0142.
    INSERT INTO messages (conversation_id, sender_id, kind, meetup_id)
    VALUES (p_conversation, p_actor, 'date_invite', v_id)
    RETURNING created_at INTO v_created;
    UPDATE conversations
       SET last_message_at = v_created, last_message_preview = NULL, last_sender_id = p_actor,
           message_count = message_count + 1
     WHERE id = p_conversation;
    UPDATE conversation_participants SET unread_count = unread_count + 1
     WHERE conversation_id = p_conversation AND user_id = v_other;
    RETURN v_id;
  END IF;

  -- A group event: rule 3, the group's owner or an admin-role member, both active.
  IF NOT EXISTS (SELECT 1 FROM groups g
                  WHERE g.id = p_group AND g.status = 'active' AND g.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM group_members gm
                  WHERE gm.group_id = p_group AND gm.user_id = p_actor AND gm.status = 'active') THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM group_members gm
                  WHERE gm.group_id = p_group AND gm.user_id = p_actor AND gm.status = 'active'
                    AND gm.role IN ('owner', 'admin')) THEN
    RAISE EXCEPTION 'permission' USING ERRCODE = '42501';
  END IF;
  INSERT INTO meetups (kind, title, cost_note, created_by, group_id, venue_id, starts_at, ends_at,
                       capacity, join_rule, status, share_with_trusted)
  VALUES ('group', p_title, p_cost_note, p_actor, p_group, p_venue, p_starts_at, v_ends,
          p_capacity, coalesce(p_join_rule, 'verified_only'), 'scheduled',
          coalesce(p_share_with_trusted, true))
  RETURNING id INTO v_id;
  INSERT INTO meetup_rsvps (meetup_id, user_id, status, responded_at)
  VALUES (v_id, p_actor, 'going', now());
  RETURN v_id;
END $$;
COMMENT ON FUNCTION create_meetup(uuid, meetup_kind_t, text, text, uuid, timestamptz, timestamptz, uuid, uuid, int, meetup_join_rule_t, boolean, int) IS
  'POST /v1/meetups (MOD-13 plan §4.1; rules 1–5, 8, 29): a date in an open conversation the actor takes part in (re-checked as send_message(): open, not read-only or hidden, not a blocked pair; one open invite; a first message takes a slot), proposed with its invite expiry, the other person invited and a date_invite message carrying the meet-up id only; or a group event by the group''s active owner or admin, scheduled, the creator going. Active venue, ends after it starts, not in the past. Definer with the 0007 actor guard. Migration 0154 (TRX-340).';
REVOKE ALL ON FUNCTION create_meetup(uuid, meetup_kind_t, text, text, uuid, timestamptz, timestamptz, uuid, uuid, int, meetup_join_rule_t, boolean, int) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 2. respond_meetup()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION respond_meetup(p_actor uuid, p_meetup uuid, p_status rsvp_status_t,
                                          p_added_to_calendar boolean)
RETURNS TABLE (o_rsvp_status rsvp_status_t, o_meetup_status meetup_status_t)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  m meetups%ROWTYPE;
  p meetup_time_proposals%ROWTYPE;
  v_status rsvp_status_t := p_status;
  v_going int;
BEGIN
  PERFORM meetup_actor_guard(p_actor);
  IF p_status IS NULL OR p_status NOT IN ('going', 'maybe', 'declined') THEN
    RAISE EXCEPTION 'invalid' USING ERRCODE = '22023';
  END IF;
  -- The meet-up locked: answers to one meet-up are serialised (capacity, rule 8).
  SELECT * INTO m FROM meetups WHERE id = p_meetup FOR UPDATE;
  IF m.id IS NULL OR NOT meetup_visible_to(p_meetup, p_actor) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF m.status IN ('cancelled', 'completed', 'expired', 'draft') OR m.ends_at <= now() THEN
    RAISE EXCEPTION 'not open' USING ERRCODE = '55000';
  END IF;

  IF m.kind = 'date' THEN
    -- The chat must still be live (review of #549): a closed chat's old date takes no answer.
    PERFORM meetup_date_live(m.conversation_id, p_actor);
    -- The invitee answers (the creator's own plan is not an invite to them).
    IF m.created_by = p_actor
       AND NOT (m.status = 'new_time_suggested'
                AND EXISTS (SELECT 1 FROM meetup_time_proposals x
                             WHERE x.meetup_id = m.id AND x.status = 'pending'
                               AND x.proposed_by <> p_actor)) THEN
      RAISE EXCEPTION 'permission' USING ERRCODE = '42501';
    END IF;
    IF p_status = 'maybe' THEN
      RAISE EXCEPTION 'invalid' USING ERRCODE = '22023';
    END IF;
    IF m.status = 'proposed' AND m.invite_expires_at IS NOT NULL AND m.invite_expires_at <= now() THEN
      RAISE EXCEPTION 'expired' USING ERRCODE = '55000';
    END IF;
    IF p_status = 'declined' THEN
      UPDATE meetups
         SET status = 'cancelled', cancelled_at = now(), cancelled_by_kind = 'member',
             cancel_reason_code = 'member_cancelled'
       WHERE id = m.id;
      UPDATE meetup_time_proposals SET status = 'declined'
       WHERE meetup_id = m.id AND status = 'pending';
      UPDATE safety_checkins SET status = 'cancelled'
       WHERE meetup_id = m.id AND status IN ('scheduled', 'due', 'snoozed');
    ELSE
      IF m.status = 'new_time_suggested' THEN
        -- Rule 6: accepting the other person's pending proposal moves the meet-up to it.
        SELECT * INTO p FROM meetup_time_proposals x
         WHERE x.meetup_id = m.id AND x.status = 'pending' AND x.proposed_by <> p_actor
         ORDER BY x.created_at DESC, x.id DESC LIMIT 1;
        IF p.id IS NULL THEN
          -- Only the actor's own proposal is pending: it is the other person's to accept.
          RAISE EXCEPTION 'permission' USING ERRCODE = '42501';
        END IF;
        IF p.starts_at <= now() THEN
          RAISE EXCEPTION 'time in the past' USING ERRCODE = '22023';
        END IF;
        UPDATE meetups SET starts_at = p.starts_at, ends_at = p.starts_at + (m.ends_at - m.starts_at)
         WHERE id = m.id;
        UPDATE meetup_time_proposals SET status = 'accepted' WHERE id = p.id;
        UPDATE meetup_time_proposals SET status = 'superseded'
         WHERE meetup_id = m.id AND status = 'pending' AND id <> p.id;
      END IF;
      UPDATE meetups SET status = 'accepted', invite_expires_at = NULL WHERE id = m.id;
    END IF;
  ELSE
    -- A group event: the active member answers under the join rule (rule 8).
    IF p_status = 'going' THEN
      IF m.join_rule = 'verified_only'
         AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = p_actor AND u.is_verified) THEN
        RAISE EXCEPTION 'verification required' USING ERRCODE = '42501';
      END IF;
      IF m.join_rule = 'approve' AND m.created_by <> p_actor
         AND NOT EXISTS (SELECT 1 FROM meetup_rsvps r
                          WHERE r.meetup_id = m.id AND r.user_id = p_actor AND r.status = 'going') THEN
        -- An approved member who answers going again stays approved (review of #549).
        v_status := 'pending_approval';
      ELSIF m.capacity IS NOT NULL THEN
        SELECT count(*) INTO v_going FROM meetup_rsvps r
         WHERE r.meetup_id = m.id AND r.status = 'going' AND r.user_id <> p_actor;
        IF v_going >= m.capacity THEN
          RAISE EXCEPTION 'full' USING ERRCODE = '55000';
        END IF;
      END IF;
    END IF;
  END IF;

  INSERT INTO meetup_rsvps (meetup_id, user_id, status, added_to_calendar, responded_at)
  VALUES (m.id, p_actor, v_status, coalesce(p_added_to_calendar, false), now())
  ON CONFLICT (meetup_id, user_id) DO UPDATE
    SET status = EXCLUDED.status, added_to_calendar = EXCLUDED.added_to_calendar,
        responded_at = EXCLUDED.responded_at;
  RETURN QUERY SELECT v_status, (SELECT x.status FROM meetups x WHERE x.id = m.id);
END $$;
COMMENT ON FUNCTION respond_meetup(uuid, uuid, rsvp_status_t, boolean) IS
  'POST /v1/meetups/{id}/rsvp (rules 5–8): a date''s invitee accepts (or, while a new time is suggested, accepts the other person''s pending proposal: the meet-up moves to it and the rest are superseded) or declines (the date is cancelled); an expired invite is refused; a group event''s active member answers under its join rule (verified only, approval, capacity counting going only). One row per member. Definer with the 0007 actor guard. Migration 0154 (TRX-340).';
REVOKE ALL ON FUNCTION respond_meetup(uuid, uuid, rsvp_status_t, boolean) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 3. propose_meetup_time()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION propose_meetup_time(p_actor uuid, p_meetup uuid, p_starts_at timestamptz)
RETURNS TABLE (o_proposal_id uuid, o_created_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  m meetups%ROWTYPE;
  v_id uuid;
  v_created timestamptz;
BEGIN
  PERFORM meetup_actor_guard(p_actor);
  SELECT * INTO m FROM meetups WHERE id = p_meetup FOR UPDATE;
  IF m.id IS NULL OR m.kind <> 'date' OR NOT meetup_visible_to(p_meetup, p_actor)
     OR NOT EXISTS (SELECT 1 FROM conversation_participants p
                     WHERE p.conversation_id = m.conversation_id AND p.user_id = p_actor) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  PERFORM meetup_date_live(m.conversation_id, p_actor);
  IF m.status NOT IN ('proposed', 'accepted', 'new_time_suggested') OR m.ends_at <= now()
     OR (m.status = 'proposed' AND m.invite_expires_at IS NOT NULL AND m.invite_expires_at <= now()) THEN
    RAISE EXCEPTION 'not open' USING ERRCODE = '55000';
  END IF;
  IF p_starts_at IS NULL OR p_starts_at <= now() THEN
    RAISE EXCEPTION 'time in the past' USING ERRCODE = '22023';
  END IF;
  UPDATE meetup_time_proposals SET status = 'superseded'
   WHERE meetup_id = m.id AND status = 'pending';
  INSERT INTO meetup_time_proposals (meetup_id, proposed_by, starts_at)
  VALUES (m.id, p_actor, p_starts_at)
  RETURNING id, created_at INTO v_id, v_created;
  UPDATE meetups SET status = 'new_time_suggested' WHERE id = m.id;
  RETURN QUERY SELECT v_id, v_created;
END $$;
COMMENT ON FUNCTION propose_meetup_time(uuid, uuid, timestamptz) IS
  'POST /v1/meetups/{id}/proposals (rule 6): either person of an open date suggests a future time; earlier pending proposals are superseded and the meet-up is new_time_suggested. Definer with the 0007 actor guard. Migration 0154 (TRX-340).';
REVOKE ALL ON FUNCTION propose_meetup_time(uuid, uuid, timestamptz) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 4. cancel_meetup()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION cancel_meetup(p_actor uuid, p_meetup uuid, p_note text)
RETURNS meetup_status_t
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  m meetups%ROWTYPE;
BEGIN
  PERFORM meetup_actor_guard(p_actor);
  SELECT * INTO m FROM meetups WHERE id = p_meetup FOR UPDATE;
  IF m.id IS NULL OR NOT meetup_visible_to(p_meetup, p_actor) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT (m.created_by = p_actor
          OR (m.kind = 'date' AND EXISTS (SELECT 1 FROM conversation_participants p
                                           WHERE p.conversation_id = m.conversation_id
                                             AND p.user_id = p_actor))
          OR (m.kind = 'group' AND EXISTS (SELECT 1 FROM group_members g
                                            WHERE g.group_id = m.group_id AND g.user_id = p_actor
                                              AND g.status = 'active'
                                              AND g.role IN ('owner', 'admin')))) THEN
    RAISE EXCEPTION 'permission' USING ERRCODE = '42501';
  END IF;
  IF m.status = 'cancelled' THEN
    RETURN m.status;
  END IF;
  IF m.status IN ('completed', 'expired') OR m.ends_at <= now() THEN
    RAISE EXCEPTION 'not open' USING ERRCODE = '55000';
  END IF;
  UPDATE meetups
     SET status = 'cancelled', cancelled_at = now(), cancelled_by_kind = 'member',
         cancel_reason_code = 'member_cancelled', cancel_note = p_note
   WHERE id = m.id;
  UPDATE meetup_time_proposals SET status = 'declined' WHERE meetup_id = m.id AND status = 'pending';
  UPDATE safety_checkins SET status = 'cancelled'
   WHERE meetup_id = m.id AND status IN ('scheduled', 'due', 'snoozed');
  RETURN 'cancelled'::meetup_status_t;
END $$;
COMMENT ON FUNCTION cancel_meetup(uuid, uuid, text) IS
  'POST /v1/meetups/{id}/cancel: the creator or the other person of a date, or the creator or an active owner or admin of the group of a group event, cancels a meet-up that has not ended; pending proposals are declined and live check-ins cancelled (rule 9). Safe to repeat. Definer with the 0007 actor guard. Migration 0154 (TRX-340).';
REVOKE ALL ON FUNCTION cancel_meetup(uuid, uuid, text) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 5. cancel_meetups_for_pair()
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION cancel_meetups_for_pair(p_actor uuid, p_other uuid)
RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_ids uuid[];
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
  SELECT coalesce(array_agg(m.id), '{}') INTO v_ids
    FROM meetups m JOIN conversations c ON c.id = m.conversation_id
   WHERE m.kind = 'date'
     AND ((c.user_a = p_actor AND c.user_b = p_other) OR (c.user_a = p_other AND c.user_b = p_actor))
     AND m.status IN ('proposed', 'accepted', 'new_time_suggested', 'scheduled')
     AND m.ends_at > now();
  UPDATE meetups
     SET status = 'cancelled', cancelled_at = now(), cancelled_by_kind = 'member',
         cancel_reason_code = 'unsafe_or_not_allowed'
   WHERE id = ANY (v_ids);
  UPDATE meetup_time_proposals SET status = 'declined'
   WHERE meetup_id = ANY (v_ids) AND status = 'pending';
  UPDATE safety_checkins SET status = 'cancelled'
   WHERE meetup_id = ANY (v_ids) AND status IN ('scheduled', 'due', 'snoozed');
  RETURN cardinality(v_ids);
END $$;
COMMENT ON FUNCTION cancel_meetups_for_pair(uuid, uuid) IS
  'Rule 29 (cancelMeetupsForPair): MOD-09''s block, in the blocker''s request, cancels the open dates between the actor and one other member (reason unsafe_or_not_allowed); proposals declined, live check-ins cancelled. The actor guard keeps the actor one of the pair. Definer. Migration 0154 (TRX-340).';
REVOKE ALL ON FUNCTION cancel_meetups_for_pair(uuid, uuid) FROM PUBLIC;
