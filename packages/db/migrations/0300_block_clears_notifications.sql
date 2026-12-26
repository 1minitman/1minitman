-- 0300 · P-1033 (TRX-809; MOD-09, MOD-11, MOD-12): what one member's answers reveal about another.
-- Phase: expand (a column and an index) and three function bodies.
--
-- 1. notifications.actor_user_id: the member a notification is about (the liker, the sender, the
--    inviter). Written by the enqueuing modules (enqueueNotification's `actor`) and copied to
--    inbox_items.actor_user_id on delivery, which nothing wrote before.
-- 2. block_member(): a new block suppresses the notifications still waiting about the other member,
--    in both directions (status 'suppressed', error 'blocked'), and deletes the inbox rows about
--    them. Instant, as STD-11 THR-25 asks; an Undo restores none of it (coordinator, 25 Dec 2026).
-- 3. send_group_invites(): a pending join request answers `already_member` only to an owner or an
--    admin, who may list such requests; a plain member gets `unavailable`. N31 names the inviter
--    as its actor.
--
-- Run notes
--   * Safe to run a second time (IF NOT EXISTS, CREATE OR REPLACE).
--   * Down: the 0218 and 0149 function bodies, DROP INDEX, then DROP COLUMN actor_user_id.

ALTER TABLE notifications
  ADD COLUMN IF NOT EXISTS actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL;

-- The block's lookup: rows still waiting, by the member they are about.
CREATE INDEX IF NOT EXISTS ix_notifications_pending_actor
  ON notifications (actor_user_id, user_id)
  WHERE actor_user_id IS NOT NULL AND status IN ('queued', 'batched', 'throttled');

CREATE OR REPLACE FUNCTION block_member(p_actor uuid, p_target uuid, p_surface text, p_undo_seconds int)
RETURNS TABLE (o_block_id uuid, o_undo_until timestamptz, o_created boolean, o_conversation_ids uuid[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_id uuid;
  v_until timestamptz;
  v_created boolean := true;
BEGIN
  -- 0007 actor guard.
  IF app_current_user_id() IS NOT NULL THEN
    IF p_actor IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  IF p_actor IS NULL OR p_target IS NULL OR p_actor = p_target THEN
    RAISE EXCEPTION 'self' USING ERRCODE = '22023';
  END IF;
  IF p_surface IS NULL OR p_surface NOT IN ('chat_actions', 'spec_profile', 'dm_thread', 'call_ended', 'group', 'report', 'blocked_list') THEN
    RAISE EXCEPTION 'bad surface' USING ERRCODE = '22023';
  END IF;
  IF p_undo_seconds IS NULL OR p_undo_seconds < 0 OR p_undo_seconds > 3600 THEN
    RAISE EXCEPTION 'bad undo seconds' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users u
                  WHERE u.id = p_target AND u.status <> 'deleted' AND u.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO public.blocks (blocker_id, blocked_id, surface, undo_until)
  VALUES (p_actor, p_target, p_surface, now() + make_interval(secs => p_undo_seconds))
  ON CONFLICT (blocker_id, blocked_id) WHERE unblocked_at IS NULL DO NOTHING
  RETURNING id, undo_until INTO v_id, v_until;
  IF v_id IS NOT NULL THEN
    -- P-1033 (TRX-809; STD-11 THR-25 "block is instant"): what is still waiting to go out about
    -- the other member, either way round, is not sent (kept as `suppressed`, error 'blocked', so
    -- the delivery history stays), and inbox rows about them are removed. An Undo restores none of
    -- it. Rows queued before 0300 carry no actor and are not reached (accepted, coordinator).
    UPDATE public.notifications n SET status = 'suppressed', error = 'blocked'
     WHERE n.status IN ('queued', 'batched', 'throttled')
       AND ((n.user_id = p_actor AND n.actor_user_id = p_target)
         OR (n.user_id = p_target AND n.actor_user_id = p_actor));
    DELETE FROM public.inbox_items i
     WHERE (i.user_id = p_actor AND i.actor_user_id = p_target)
        OR (i.user_id = p_target AND i.actor_user_id = p_actor);
  END IF;
  IF v_id IS NULL THEN
    v_created := false;
    SELECT b.id, b.undo_until INTO v_id, v_until
      FROM public.blocks b
     WHERE b.blocker_id = p_actor AND b.blocked_id = p_target AND b.unblocked_at IS NULL;
  END IF;
  RETURN QUERY
    SELECT v_id, v_until, v_created,
           coalesce((SELECT array_agg(c.id ORDER BY c.id) FROM public.conversations c
                      WHERE c.user_a = LEAST(p_actor, p_target) AND c.user_b = GREATEST(p_actor, p_target)
                        AND c.state <> 'closed'), '{}'::uuid[]);
END $$;
REVOKE ALL ON FUNCTION block_member(uuid, uuid, text, int) FROM PUBLIC;
COMMENT ON FUNCTION block_member(uuid, uuid, text, int) IS
  'H4 block (MOD-09-API-03): writes the actor''s live block on the target with undo_until = now() + undo_seconds, once per live pair (a repeat returns the live row, created false), and returns the pair''s conversations not closed for the API''s close_conversation() calls. Any existing, not deleted member can be blocked. Refusals: 42501 actor mismatch / member context required, 22023 self / bad surface / bad undo seconds, P0002 not found. Migration 0099 (P-0484, TRX-277); blocked_list added by 0218 (P-0755, TRX-532).';


CREATE OR REPLACE FUNCTION send_group_invites(p_member uuid, p_group uuid, p_ids uuid[])
RETURNS TABLE (user_id uuid, invite_id uuid, reason text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  g groups%ROWTYPE;
  v_role group_role_t;
  v_batch int := greatest(group_config_int('groups.invite_batch_max', 20), 1);
  v_days int := greatest(group_config_int('groups.invite_expiry_days', 14), 1);
  v_cooldown int := greatest(group_config_int('groups.invite_decline_cooldown_days', 30), 1);
  v_id uuid; v_n int := 0; v_them group_members%ROWTYPE; v_invite uuid;
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF p_member IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = session_user AND x.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO g FROM groups WHERE id = p_group FOR UPDATE;
  IF NOT FOUND OR g.deleted_at IS NOT NULL OR g.status IN ('pending_review', 'removed', 'deleted')
     OR is_blocked_pair(p_member, g.owner_id) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  SELECT gm.role INTO v_role FROM group_members gm
   WHERE gm.group_id = p_group AND gm.user_id = p_member AND gm.status = 'active';
  IF v_role IS NULL THEN
    IF g.join_rule = 'invite' THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
    END IF;
    RAISE EXCEPTION 'group role required' USING ERRCODE = '42501';
  END IF;
  IF g.status = 'paused' THEN
    RAISE EXCEPTION 'group paused' USING ERRCODE = '55000';
  END IF;
  -- GAP-MOD12-32: in an invite-only group only the owner and admins invite.
  IF g.join_rule = 'invite' AND v_role = 'member' THEN
    RAISE EXCEPTION 'group role required' USING ERRCODE = '42501';
  END IF;

  FOREACH v_id IN ARRAY coalesce(p_ids, '{}') LOOP
    v_n := v_n + 1;
    user_id := v_id; invite_id := NULL; reason := NULL;
    IF v_n > v_batch THEN
      reason := 'over_batch'; RETURN NEXT; CONTINUE;
    END IF;
    IF v_id = p_member THEN
      reason := 'not_connected'; RETURN NEXT; CONTINUE;
    END IF;
    IF is_blocked_pair(p_member, v_id) OR NOT group_invite_reachable(v_id) THEN
      reason := 'unavailable'; RETURN NEXT; CONTINUE;
    END IF;
    IF NOT group_invite_connected(p_member, v_id) THEN
      reason := 'not_connected'; RETURN NEXT; CONTINUE;
    END IF;
    SELECT * INTO v_them FROM group_members gm WHERE gm.group_id = p_group AND gm.user_id = v_id;
    IF FOUND AND v_them.status = 'active' THEN
      reason := 'already_member'; RETURN NEXT; CONTINUE;
    END IF;
    -- P-1033 (TRX-809): a pending join request is for the managers to see (0149 lists them to
    -- owners and admins only); a plain member is told only that the person can't be invited.
    IF FOUND AND v_them.status = 'pending_approval' THEN
      reason := CASE WHEN v_role IN ('owner', 'admin') THEN 'already_member' ELSE 'unavailable' END;
      RETURN NEXT; CONTINUE;
    END IF;
    -- GAP-MOD12-33: a member a manager removed comes back only on a manager's invite.
    IF FOUND AND (v_them.status = 'banned' OR (v_them.status = 'removed' AND v_role = 'member')) THEN
      reason := 'unavailable'; RETURN NEXT; CONTINUE;
    END IF;
    -- GAP-MOD12-35: a decline holds off the same inviter for the cooldown; others may still invite.
    IF EXISTS (SELECT 1 FROM group_invites i
                WHERE i.group_id = p_group AND i.invitee_id = v_id AND i.inviter_id = p_member
                  AND i.status = 'declined'
                  AND i.responded_at > now() - make_interval(days => v_cooldown)) THEN
      reason := 'declined_recently'; RETURN NEXT; CONTINUE;
    END IF;
    UPDATE group_invites i SET status = 'expired'
     WHERE i.group_id = p_group AND i.invitee_id = v_id AND i.status = 'pending' AND i.expires_at <= now();
    INSERT INTO group_invites (group_id, inviter_id, invitee_id, expires_at)
    VALUES (p_group, p_member, v_id, now() + make_interval(days => v_days))
    ON CONFLICT (group_id, invitee_id) WHERE status = 'pending' DO NOTHING
    RETURNING id INTO v_invite;
    IF v_invite IS NULL THEN
      reason := 'already_invited'; RETURN NEXT; CONTINUE;
    END IF;
    -- N31 "group invite received" to the invitee, one row per channel of the template.
    -- P-1033 (TRX-809): the inviter is the actor, so a block between them clears it.
    INSERT INTO notifications (user_id, template_code, channel, locale, params, dedupe_key,
                               actor_user_id)
    -- The copy's argument is `group` (packages/i18n notification-copy N31; TRX-176).
    SELECT v_id, t.code, ch, u.locale, jsonb_build_object('group', g.name, 'group_id', p_group),
           'n31:' || v_invite::text || ':' || ch::text, p_member
      FROM notification_templates t, unnest(t.channels) AS ch, users u
     WHERE t.code = 'N31' AND u.id = v_id
    ON CONFLICT DO NOTHING;
    invite_id := v_invite; RETURN NEXT;
    v_invite := NULL;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION send_group_invites(uuid, uuid, uuid[]) FROM PUBLIC;
COMMENT ON FUNCTION send_group_invites(uuid, uuid, uuid[]) IS 'An active member invites people they are connected to (P-0550, TRX-335; rule 15; GAP-MOD12-18, -32 to -34): at most groups.invite_batch_max, each invited (N31) or skipped with a reason.';
