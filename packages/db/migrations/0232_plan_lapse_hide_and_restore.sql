-- 0232 · MOD-10 follow-up: a lapse hides what the lower plan does not allow, and a new grant
-- shows it again (P-0820; TRX-595; closes GAP-MOD10-66; rules 10 and 11), as ruled by
-- api-coordinator on 21 Dec 2026. Phase: expand; two functions added, one function body
-- redefined, two partial indexes.
--
-- Every way a plan ends (billing.grace for a failed web renewal, RevenueCat's expiry in
-- billing.sync, a cancel at period end or a grant past its end fixed by entitlements.reconcile, a
-- refund, an admin revoke, a trial's end) and every way one starts again (a purchase, a trial, an
-- admin comp, the badge, a resync) ends in refresh_member_role() (0115), so both halves live there
-- and every source acts alike. `billing.grace`'s lapse port stays unwired: it saw only failed web
-- renewals.
--
-- 1. apply_plan_lapse(member, old plan, new role), when the plan drops (gold to premium or free,
--    premium to free; a role change alone, such as a withdrawn consent, does not call it). Under the
--    member's media lock, against the new role's limits (a null value: no limit):
--      * The member's BL6 choice: the newest saved `lapse_choices` row from the old plan whose
--        hide_until is still ahead. Kept are its ids, at most up to the limit; without a choice,
--        the defaults (the plan's Recommendation for rule 11, adopted by the coordinator): the
--        lowest positions for photos and clips, the most recently active conversations.
--      * The main photo always stays. Other visible photos and clips not kept get hidden_reason
--        `plan_lapsed`, until the choice's hide_until, else now + `lapse.hide_extras_days`. With
--        that key missing the extras are still hidden (rule 10 is about the limits), with
--        hidden_until NULL, which `lapse.purge` never deletes, and a warning is raised.
--      * The member's open slot-holding conversations not kept become read-only for the member
--        (`read_only_reason = 'plan_lapsed'`). Another reason's hide or read-only is never touched.
--    A drop that is not billing's (unverified with a paid grant still live: a badge revoked,
--    consent withdrawn) applies the same limits with the defaults and no end (hidden_until NULL),
--    so lapse.purge never deletes a paying member's media for it; verification back restores it
--    (coordinator, 21 Dec 2026; GAP-MOD10-95 asks owner and legal about consent withdrawal).
--    Run again, it finds every slot and conversation already within the limit and changes nothing.
-- 2. restore_plan_lapsed(member, role). With nothing hidden by a lapse it returns at once, on two
--    partial indexes (below), so the common call costs two index probes. Otherwise, under the
--    member's media lock (0096's `media:<member>`, taken after refresh_member_role's users row
--    lock; no grant path holds the media lock first), it:
--      * shows `plan_lapsed` photos and clips again, lowest position first, while the visible slots
--        of that kind are under the role's `media.photos_max` / `media.clips_max` (a null value:
--        no limit). The visible slots are those with no hidden_reason; another reason's hide
--        (moderation, member, pending_upgrade) is never touched and does not count.
--      * clears `plan_lapsed` read-only on the member's slot-holding conversations, most recent
--        activity first (`conversations.last_message_at`), while the open ones (slot held, not
--        read-only, not hidden) are under `chat.open_conversations` (null: no limit). A
--        `restricted` read-only is never touched.
--    A lowered role finds itself at or over its limits, so it restores nothing. Run twice, the
--    second run finds nothing under the limit to restore. `lapse.purge` (P-0526) still deletes
--    what stays hidden past hidden_until and keeps its own re-check as the backstop.
-- 3. refresh_member_role(): 0115's body (the latest; no later migration redefines it), with one
--    added block: after a role or plan change, apply_plan_lapse() when the plan dropped, else
--    restore_plan_lapsed(). The
--    signature, SECURITY DEFINER, SET search_path and the grant in roles/roles.sql are unchanged;
--    REVOKE FROM PUBLIC is asserted again.
--
-- Run notes
--   * Every statement is safe to run a second time.
--   * No grant: both functions are called only from refresh_member_role(), as its owner.

CREATE INDEX IF NOT EXISTS idx_profile_media_plan_lapsed
  ON profile_media (user_id) WHERE hidden_reason = 'plan_lapsed';
CREATE INDEX IF NOT EXISTS idx_cp_plan_lapsed
  ON conversation_participants (user_id) WHERE read_only_reason = 'plan_lapsed';

CREATE OR REPLACE FUNCTION apply_plan_lapse(p_user uuid, p_from_plan plan_t, p_role member_role_t)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_choice boolean := false; v_media uuid[] := '{}'; v_convs uuid[] := '{}';
        v_until timestamptz; v_days jsonb; v_limit jsonb; v_max int; v_kind text; v_paid boolean;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('media:' || p_user::text, 0));
  -- An unverified member with a paid grant still live did not drop for billing: verification was
  -- lost (a badge revoked, consent withdrawn); a downgrade keeps verification, so it stays
  -- billing's. The limits still apply, but undated and with the defaults, so lapse.purge never
  -- deletes a paying member's media for it (coordinator, 21 Dec 2026).
  v_paid := NOT (SELECT u.is_verified FROM public.users u WHERE u.id = p_user)
            AND EXISTS (SELECT 1 FROM public.entitlement_grants g
                         WHERE g.user_id = p_user AND g.revoked_at IS NULL
                           AND g.plan_code IS NOT NULL AND g.plan_code <> 'free'
                           AND g.starts_at <= now() AND (g.ends_at IS NULL OR g.ends_at > now()));
  SELECT true, lc.kept_media_ids, lc.kept_conversation_ids, lc.hide_until
    INTO v_choice, v_media, v_convs, v_until
    FROM public.lapse_choices lc
   WHERE lc.user_id = p_user AND lc.from_plan = p_from_plan AND lc.saved_at IS NOT NULL
     AND lc.hide_until > now() AND NOT v_paid
   ORDER BY lc.saved_at DESC, lc.id DESC
   LIMIT 1;
  v_choice := coalesce(v_choice, false);
  IF NOT v_choice AND v_paid THEN
    v_media := '{}';
    v_convs := '{}';
    v_until := NULL;
  ELSIF NOT v_choice THEN
    v_media := '{}';
    v_convs := '{}';
    SELECT rc.value INTO v_days FROM public.remote_config rc WHERE rc.key = 'lapse.hide_extras_days';
    IF v_days IS NULL OR jsonb_typeof(v_days) <> 'number' THEN
      RAISE WARNING 'lapse.hide_extras_days is missing: extras hidden without an end (P-0820)';
      v_until := NULL;
    ELSE
      v_until := now() + make_interval(days => (v_days #>> '{}')::int);
    END IF;
  END IF;

  FOREACH v_kind IN ARRAY ARRAY['photo', 'clip'] LOOP
    SELECT re.value INTO v_limit FROM public.role_entitlements re
     WHERE re.role = p_role
       AND re.entitlement_key = CASE v_kind WHEN 'photo' THEN 'media.photos_max' ELSE 'media.clips_max' END;
    CONTINUE WHEN v_limit IS NULL OR jsonb_typeof(v_limit) = 'null';
    v_max := (v_limit #>> '{}')::int;
    UPDATE public.profile_media pm SET hidden_reason = 'plan_lapsed', hidden_until = v_until
      FROM (SELECT m.media_id, m.is_main, m.media_id = ANY(v_media) AS chosen,
                   row_number() OVER (ORDER BY m.is_main DESC, (m.media_id = ANY(v_media)) DESC,
                                               m.position, m.media_id) AS rn
              FROM public.profile_media m
             WHERE m.user_id = p_user AND m.kind = v_kind::media_kind_t AND m.hidden_reason IS NULL) r
     WHERE pm.user_id = p_user AND pm.media_id = r.media_id AND NOT r.is_main
       AND (r.rn > v_max OR (v_choice AND NOT r.chosen));
  END LOOP;

  SELECT re.value INTO v_limit FROM public.role_entitlements re
   WHERE re.role = p_role AND re.entitlement_key = 'chat.open_conversations';
  IF v_limit IS NOT NULL AND jsonb_typeof(v_limit) <> 'null' THEN
    v_max := (v_limit #>> '{}')::int;
    UPDATE public.conversation_participants cp SET read_only_reason = 'plan_lapsed'
      FROM (SELECT p.conversation_id, p.conversation_id = ANY(v_convs) AS chosen,
                   row_number() OVER (ORDER BY (p.conversation_id = ANY(v_convs)) DESC,
                                               c.last_message_at DESC NULLS LAST,
                                               p.conversation_id) AS rn
              FROM public.conversation_participants p
              JOIN public.conversations c ON c.id = p.conversation_id
             WHERE p.user_id = p_user AND p.holds_slot AND p.read_only_reason IS NULL
               AND p.hidden_at IS NULL) r
     WHERE cp.user_id = p_user AND cp.conversation_id = r.conversation_id
       AND (r.rn > v_max OR (v_choice AND NOT r.chosen));
  END IF;
END $$;

REVOKE ALL ON FUNCTION apply_plan_lapse(uuid, plan_t, member_role_t) FROM PUBLIC;
COMMENT ON FUNCTION apply_plan_lapse(uuid, plan_t, member_role_t) IS 'P-0820 (TRX-595): on a plan drop, hides the photos and clips and makes read-only the conversations above the new role''s limits, keeping the saved BL6 choice or the defaults (lowest position; most recent activity); the main photo always stays. Called only from refresh_member_role().';

CREATE OR REPLACE FUNCTION restore_plan_lapsed(p_user uuid, p_role member_role_t)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_media boolean; v_conv boolean; v_limit jsonb; v_kind text; v_free int;
BEGIN
  v_media := EXISTS (SELECT 1 FROM public.profile_media
                      WHERE user_id = p_user AND hidden_reason = 'plan_lapsed');
  v_conv := EXISTS (SELECT 1 FROM public.conversation_participants
                     WHERE user_id = p_user AND read_only_reason = 'plan_lapsed');
  IF NOT (v_media OR v_conv) THEN
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('media:' || p_user::text, 0));

  IF v_media THEN
    FOREACH v_kind IN ARRAY ARRAY['photo', 'clip'] LOOP
      SELECT re.value INTO v_limit FROM public.role_entitlements re
       WHERE re.role = p_role
         AND re.entitlement_key = CASE v_kind WHEN 'photo' THEN 'media.photos_max' ELSE 'media.clips_max' END;
      IF v_limit IS NULL OR jsonb_typeof(v_limit) = 'null' THEN
        v_free := NULL;
      ELSE
        SELECT greatest((v_limit #>> '{}')::int - count(*)::int, 0) INTO v_free
          FROM public.profile_media
         WHERE user_id = p_user AND kind = v_kind::media_kind_t AND hidden_reason IS NULL;
      END IF;
      CONTINUE WHEN v_free = 0;
      -- Locked and limited once, in a CTE: as a FROM subquery a generic plan may rescan it per
      -- row, skip the rows this statement already changed, and take more than the limit (#786).
      WITH back AS MATERIALIZED (
        SELECT media_id FROM public.profile_media
         WHERE user_id = p_user AND kind = v_kind::media_kind_t
           AND hidden_reason = 'plan_lapsed'
         ORDER BY position, media_id
         LIMIT v_free
         FOR UPDATE)
      UPDATE public.profile_media pm SET hidden_reason = NULL, hidden_until = NULL
        FROM back
       WHERE pm.user_id = p_user AND pm.media_id = back.media_id;
    END LOOP;
  END IF;

  IF v_conv THEN
    SELECT re.value INTO v_limit FROM public.role_entitlements re
     WHERE re.role = p_role AND re.entitlement_key = 'chat.open_conversations';
    IF v_limit IS NULL OR jsonb_typeof(v_limit) = 'null' THEN
      v_free := NULL;
    ELSE
      SELECT greatest((v_limit #>> '{}')::int - count(*)::int, 0) INTO v_free
        FROM public.conversation_participants
       WHERE user_id = p_user AND holds_slot AND read_only_reason IS NULL AND hidden_at IS NULL;
    END IF;
    IF v_free IS DISTINCT FROM 0 THEN
      -- Locked and limited once, in a CTE: as a FROM subquery a generic plan may rescan it per
      -- row, skip the rows this statement already changed, and take more than the limit (#786).
      WITH back AS MATERIALIZED (
        SELECT p.conversation_id FROM public.conversation_participants p
          JOIN public.conversations c ON c.id = p.conversation_id
         WHERE p.user_id = p_user AND p.holds_slot AND p.hidden_at IS NULL
           AND p.read_only_reason = 'plan_lapsed'
         ORDER BY c.last_message_at DESC NULLS LAST, p.conversation_id
         LIMIT v_free
         FOR UPDATE OF p)
      UPDATE public.conversation_participants cp SET read_only_reason = NULL
        FROM back
       WHERE cp.user_id = p_user AND cp.conversation_id = back.conversation_id;
    END IF;
  END IF;
END $$;

REVOKE ALL ON FUNCTION restore_plan_lapsed(uuid, member_role_t) FROM PUBLIC;
COMMENT ON FUNCTION restore_plan_lapsed(uuid, member_role_t) IS 'P-0820 (TRX-595): shows plan_lapsed media and clears plan_lapsed read-only up to the role''s limits (lowest position; most recent activity); returns at once when the member has nothing hidden by a lapse. Called only from refresh_member_role().';

CREATE OR REPLACE FUNCTION refresh_member_role(p_user uuid, p_reason text, p_actor actor_kind_t DEFAULT 'system', p_admin uuid DEFAULT NULL)
RETURNS member_role_t LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_old_role member_role_t; v_old_plan plan_t; v_new_role member_role_t; v_new_plan plan_t;
        v_actor actor_kind_t := p_actor; v_admin uuid := p_admin;
BEGIN
  -- 0007 actor guard; a member records only its own change.
  IF app_current_user_id() IS NOT NULL THEN
    IF p_user IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
    v_actor := 'member';
    v_admin := NULL;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  ELSIF p_actor = 'admin' AND p_admin IS NULL THEN
    RAISE EXCEPTION 'an admin change names its admin' USING ERRCODE = '22004';
  END IF;
  SELECT u.role, u.plan INTO v_old_role, v_old_plan FROM public.users u WHERE u.id = p_user FOR UPDATE;
  SELECT c.role, c.plan INTO v_new_role, v_new_plan FROM public.compute_member_role(p_user) c;
  IF v_new_role IS DISTINCT FROM v_old_role OR v_new_plan IS DISTINCT FROM v_old_plan THEN
    UPDATE public.users SET role = v_new_role, plan = v_new_plan, role_recomputed_at = now() WHERE id = p_user;
    INSERT INTO public.role_history (user_id, from_role, to_role, from_plan, to_plan, reason, actor_kind, admin_id)
    VALUES (p_user, v_old_role, v_new_role, v_old_plan, v_new_plan, p_reason, v_actor, v_admin);
    -- 0232 (P-0820): a plan drop hides what the new role does not allow; anything else shows
    -- again what a lapse hid, up to the new role's limits.
    IF v_new_plan < v_old_plan THEN
      PERFORM public.apply_plan_lapse(p_user, v_old_plan, v_new_role);
    ELSE
      PERFORM public.restore_plan_lapsed(p_user, v_new_role);
    END IF;
  END IF;
  RETURN v_new_role;
END $$;

REVOKE ALL ON FUNCTION refresh_member_role(uuid, text, actor_kind_t, uuid) FROM PUBLIC;
