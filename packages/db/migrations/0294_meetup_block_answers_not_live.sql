-- 0294 · MOD-09 follow-up (P-1017; TRX-793; P-1010 finding 2): a blocked pair is never told it is
-- blocked (MOD-09 rule 12; MOD-08 rule 20). meetup_date_live() and create_meetup() raised a
-- separate `blocked` (42501, the API's 403 `blocked`) before the not-live check; a blocked pair
-- now gets the same `not live` (55000, 409 `illegal_state`) as an unmatched or closed
-- conversation. MOD-13 rule 29 asks only that a blocked pair cannot plan or keep a date, which
-- still holds (coordinator ruling, 25 Dec 2026). Phase: expand; functions only.
--
-- Each function is 0154's body with that one condition merged; signatures, owners, grants and
-- SECURITY settings are unchanged (CREATE OR REPLACE keeps them).
--
-- Run notes
--   * Safe on a live database and to run a second time.
--   * Down: 0154's definitions.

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
  -- P-1017: a blocked pair gets the answer of a conversation that is not live (MOD-09 rule 12).
  IF is_blocked_pair(c.user_a, c.user_b)
     OR c.state <> 'open' OR cp.read_only_reason IS NOT NULL OR cp.hidden_at IS NOT NULL THEN
    RAISE EXCEPTION 'not live' USING ERRCODE = '55000';
  END IF;
END $$;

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
    -- P-1017: a blocked pair gets the answer of a conversation that is not live (MOD-09 rule 12).
    IF is_blocked_pair(p_actor, v_other)
       OR c.state <> 'open' OR cp.read_only_reason IS NOT NULL OR cp.hidden_at IS NOT NULL THEN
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
