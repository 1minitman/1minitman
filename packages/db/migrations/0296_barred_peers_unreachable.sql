-- 0296 · MOD-08 follow-up (P-1019; TRX-795; P-1010 finding 6): a banned or suspended member is no
-- longer reachable through the writes that skipped the peer's status. Phase: expand; functions only.
--
--   * member_barred(): users.status 'banned' or 'suspended'. Only those two (coordinator, 25 Dec
--     2026): restricted and deletion-pending members stay reachable as today; profiles.is_hidden
--     is not used (a rejected main photo hides a profile too).
--   * send_message(): a barred peer is answered as a blocked one: 55000 'not live' (409
--     conversation_not_live).
--   * create_meetup(): a date with a barred other member, the same 'not live' (0294's body).
--   * decide_join_request(): approving a barred member answers as across a block: not found.
--     A decline is unchanged.
--
-- Each function is its latest body (0084, 0294, 0146) with only that change; owners, grants and
-- security settings are unchanged (CREATE OR REPLACE keeps them). Whether a ban should close the
-- member's threads, and whether a deletion-pending member stays reachable, are GAP-MOD08-69.
--
-- Run notes
--   * Safe on a live database and to run a second time.
--   * Down: the earlier definitions; then DROP FUNCTION member_barred(uuid).

-- Whether a member is banned or suspended (P-1010 finding 6; coordinator, 25 Dec 2026). Restricted
-- and deletion-pending members are not barred: they stay reachable in their existing chats.
CREATE OR REPLACE FUNCTION member_barred(p_user uuid)
RETURNS boolean
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM users u
                  WHERE u.id = p_user AND u.status IN ('banned', 'suspended'));
$$;
REVOKE ALL ON FUNCTION member_barred(uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION send_message(p_conversation uuid, p_sender uuid, p_client_msg_id uuid,
                                        p_kind message_kind_t, p_body text, p_reply_to uuid,
                                        p_effect_key text, p_media uuid[],
                                        p_safety_verdict safety_verdict_t, p_safety_flags text[],
                                        p_slot_limit int)
RETURNS TABLE (o_replayed boolean, o_message_id uuid, o_created_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_id uuid := uuid_v7();
  v_known message_client_ids%ROWTYPE;
  c conversations%ROWTYPE;
  cp conversation_participants%ROWTYPE;
  v_other uuid;
  v_created timestamptz;
  v_media_kind media_kind_t;
  v_bad int;
BEGIN
  -- 0007 actor guard (see the header of 0007).
  IF app_current_user_id() IS NOT NULL THEN
    IF p_sender IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('text', 'voice', 'image') THEN
    RAISE EXCEPTION 'kind not allowed' USING ERRCODE = '22023';
  END IF;
  IF p_safety_verdict IS NULL OR p_safety_verdict NOT IN ('clean', 'warned') THEN
    RAISE EXCEPTION 'safety verdict not allowed' USING ERRCODE = '22023';
  END IF;

  -- a. Idempotency first (rule 22).
  INSERT INTO message_client_ids (sender_id, client_msg_id, conversation_id, message_id)
  VALUES (p_sender, p_client_msg_id, p_conversation, v_id)
  ON CONFLICT (sender_id, client_msg_id) DO NOTHING;
  IF NOT FOUND THEN
    SELECT * INTO v_known FROM message_client_ids
     WHERE sender_id = p_sender AND client_msg_id = p_client_msg_id;
    IF v_known.conversation_id IS DISTINCT FROM p_conversation THEN
      RAISE EXCEPTION 'client id reused' USING ERRCODE = '22023';
    END IF;
    RETURN QUERY SELECT true, m.id, m.created_at FROM messages m
                  WHERE m.conversation_id = v_known.conversation_id AND m.id = v_known.message_id;
    RETURN;
  END IF;

  -- b. The conversation, locked: sends in one conversation are serialised (its counters move).
  SELECT * INTO c FROM conversations WHERE id = p_conversation FOR NO KEY UPDATE;
  SELECT * INTO cp FROM conversation_participants
   WHERE conversation_id = p_conversation AND user_id = p_sender;
  IF c.id IS NULL OR cp.user_id IS NULL THEN
    RAISE EXCEPTION 'not a participant' USING ERRCODE = '42501';
  END IF;
  v_other := CASE WHEN c.user_a = p_sender THEN c.user_b ELSE c.user_a END;
  -- P-1019: a banned or suspended peer is answered as a block (the not-live answer).
  IF c.state <> 'open' OR cp.read_only_reason IS NOT NULL OR cp.hidden_at IS NOT NULL
     OR is_blocked_pair(p_sender, v_other) OR member_barred(v_other) THEN
    RAISE EXCEPTION 'not live' USING ERRCODE = '55000';
  END IF;

  -- c. A new thread for the sender takes a slot (GAP-MOD08-01; rule 13).
  IF NOT cp.holds_slot THEN
    IF EXISTS (SELECT 1 FROM account_restrictions r
                WHERE r.user_id = p_sender AND r.lifted_at IS NULL AND r.starts_at <= now()
                  AND (r.ends_at IS NULL OR r.ends_at > now()) AND 'new_conversations' = ANY (r.scope)) THEN
      RAISE EXCEPTION 'restricted' USING ERRCODE = '42501';
    END IF;
    PERFORM acquire_conversation_slot(p_conversation, p_sender, p_slot_limit);
  END IF;

  -- d. What the message points at.
  IF p_reply_to IS NOT NULL AND NOT EXISTS (SELECT 1 FROM messages m
                                            WHERE m.conversation_id = p_conversation AND m.id = p_reply_to) THEN
    RAISE EXCEPTION 'reply not found' USING ERRCODE = '22023';
  END IF;
  IF p_effect_key IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM message_effects e JOIN users u ON u.id = p_sender
        WHERE e.key = p_effect_key AND e.is_active AND u.role >= e.min_role) THEN
    RAISE EXCEPTION 'effect not allowed' USING ERRCODE = '22023';
  END IF;
  v_media_kind := CASE WHEN p_kind = 'voice' THEN 'chat_voice' ELSE 'chat_image' END;
  IF (p_kind = 'voice' AND coalesce(cardinality(p_media), 0) <> 1)
     OR (p_kind = 'image' AND coalesce(cardinality(p_media), 0) = 0) THEN
    RAISE EXCEPTION 'media not usable' USING ERRCODE = '22023';
  END IF;
  IF v_media_kind = 'chat_image'
     AND coalesce(cardinality(p_media), 0) > config_int('chat.images_per_message_max', 10) THEN
    RAISE EXCEPTION 'too many images' USING ERRCODE = '22023';
  END IF;
  IF coalesce(cardinality(p_media), 0) > 0 THEN
    SELECT count(*) INTO v_bad FROM unnest(p_media) AS x(id)
     WHERE NOT EXISTS (SELECT 1 FROM media_assets a
                        WHERE a.id = x.id AND a.user_id = p_sender AND a.kind = v_media_kind
                          AND a.status = 'active' AND a.moderation_status = 'approved'
                          AND a.deleted_at IS NULL);
    IF v_bad > 0 OR cardinality(p_media) <> (SELECT count(DISTINCT x) FROM unnest(p_media) AS x) THEN
      RAISE EXCEPTION 'media not usable' USING ERRCODE = '22023';
    END IF;
    IF p_kind = 'voice' AND EXISTS (SELECT 1 FROM media_assets a
                                     WHERE a.id = p_media[1]
                                       AND (a.duration_ms IS NULL
                                            OR a.duration_ms > config_int('chat.voice_max_seconds', 60) * 1000)) THEN
      RAISE EXCEPTION 'voice too long' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- e. The message and what moves with it.
  INSERT INTO messages (conversation_id, id, sender_id, kind, body, reply_to_id, effect_key,
                        safety_flags, safety_verdict)
  VALUES (p_conversation, v_id, p_sender, p_kind, p_body, p_reply_to, p_effect_key,
          coalesce(p_safety_flags, '{}'), p_safety_verdict)
  RETURNING created_at INTO v_created;
  INSERT INTO message_attachments (conversation_id, message_id, message_created_at, media_id, position)
  SELECT p_conversation, v_id, v_created, x.id, (x.n - 1)::smallint
    FROM unnest(coalesce(p_media, '{}'::uuid[])) WITH ORDINALITY AS x(id, n);
  UPDATE conversations
     SET last_message_at = v_created,
         last_message_preview = CASE WHEN p_kind = 'text' THEN left(p_body, 120) END,
         last_sender_id = p_sender,
         message_count = message_count + 1
   WHERE id = p_conversation;
  UPDATE conversation_participants SET unread_count = unread_count + 1
   WHERE conversation_id = p_conversation AND user_id = v_other;
  UPDATE message_failures SET resolution = 'sent', resolved_at = now()
   WHERE sender_id = p_sender AND client_msg_id = p_client_msg_id AND resolved_at IS NULL;
  RETURN QUERY SELECT false, v_id, v_created;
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
    -- P-1019: and a banned or suspended other member, with the same answer.
    IF is_blocked_pair(p_actor, v_other) OR member_barred(v_other)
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

CREATE OR REPLACE FUNCTION decide_join_request(p_manager uuid, p_group uuid, p_user uuid,
                                               p_approve boolean)
RETURNS group_member_status_t
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE g groups%ROWTYPE; v_them group_members%ROWTYPE;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_manager IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO g FROM groups WHERE id = p_group FOR UPDATE;
  IF NOT FOUND OR group_manager_role(p_manager, p_group) IS NULL THEN
    RAISE EXCEPTION 'group role required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_them FROM group_members WHERE group_id = p_group AND user_id = p_user FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_them.status <> 'pending_approval' THEN
    RAISE EXCEPTION 'not pending' USING ERRCODE = '55000';
  END IF;
  IF NOT p_approve THEN
    -- GAP-MOD12-27: a declined request is `removed`; the member may ask again.
    UPDATE group_members SET status = 'removed', removed_by = p_manager, left_at = now()
     WHERE group_id = p_group AND user_id = p_user;
    RETURN 'removed';
  END IF;
  -- Only approval is refused across a blocked pair: a block never shields from a decline.
  -- P-1019: a banned or suspended member is refused approval with the same answer.
  IF is_blocked_pair(p_manager, p_user) OR member_barred(p_user) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF g.member_count >= group_member_cap(g.max_members) THEN
    RAISE EXCEPTION 'group full' USING ERRCODE = '53400';
  END IF;
  UPDATE group_members SET status = 'active', joined_at = now(), removed_by = NULL, left_at = NULL
   WHERE group_id = p_group AND user_id = p_user;
  UPDATE groups SET member_count = member_count + 1 WHERE id = p_group;
  -- N32 "join request approved" to the member, one row per channel of the template.
  INSERT INTO notifications (user_id, template_code, channel, locale, params, dedupe_key)
  -- The copy's argument is `group` (packages/i18n notification-copy N32; TRX-176); group_id for the link.
  SELECT p_user, t.code, ch, u.locale, jsonb_build_object('group', g.name, 'group_id', p_group),
         'n32:' || p_group::text || ':' || (extract(epoch FROM v_them.requested_at) * 1000000)::bigint || ':' || ch::text
    FROM notification_templates t, unnest(t.channels) AS ch, users u
   WHERE t.code = 'N32' AND u.id = p_user
  ON CONFLICT DO NOTHING;
  RETURN 'active';
END $$;
