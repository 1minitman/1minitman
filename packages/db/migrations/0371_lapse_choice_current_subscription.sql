-- 0371 · MOD-10 (P-1398; TRX-1173; closes GAP-MOD10-127): a lapse keeps the member's BL6 choice
-- however early it was saved. Phase: expand; one function body redefined.
--
-- A saved choice's `hide_until` is held by the `lapse_choices` CHECK to 90 days from the save
-- (P-0514). apply_plan_lapse() (0370) read only choices with `hide_until > now()`, so a choice
-- saved more than 90 days before the lapse (a yearly plan cancelled early) was passed over and the
-- member's kept items fell back to the defaults (review of #1313). Now (coordinator, 1 Jan 2027,
-- option a):
--
--   * The choice is the member's latest saved one for the subscription that is lapsing (their
--     latest on the old plan, by period end) and saved in its current period
--     (`saved_at >= current_period_start`), whatever its `hide_until`. A choice from an earlier
--     subscription or an earlier period of this one is ignored.
--   * It is re-stamped at the lapse as in 0370, so the CHECK holds.
--   * Missing key with a choice whose own end has passed: the extras are hidden with no end and a
--     warning, as without a choice, never with an end in the past.
-- The worker's lapse.purge keeps a choice while its subscription has not lapsed (same task), so a
-- choice saved more than 180 days ahead is still there at the lapse.
-- Everything else in apply_plan_lapse() is 0370's, unchanged.
--
-- Run notes
--   * Safe on a live database: the function is replaced in one statement; no row changes until
--     the next lapse.
--   * Down: re-run 0370's definition of apply_plan_lapse().

CREATE OR REPLACE FUNCTION apply_plan_lapse(p_user uuid, p_from_plan plan_t, p_role member_role_t)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_choice boolean := false; v_media uuid[] := '{}'; v_convs uuid[] := '{}';
        v_until timestamptz; v_limit jsonb; v_max int; v_kind text; v_paid boolean;
        v_choice_id uuid; v_sub uuid; v_period_start timestamptz;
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
  -- P-1398 (TRX-1173; GAP-MOD10-127): the choice is the member's latest saved for the
  -- subscription that is lapsing now (their latest on the old plan) and for its current period,
  -- whatever its own hide_until: a choice saved more than 90 days before the lapse (a yearly plan
  -- cancelled early) has a hide_until before the lapse, held there by the CHECK. A choice left from
  -- an earlier subscription, or an earlier period of this one, is not this lapse's.
  SELECT s.id, s.current_period_start INTO v_sub, v_period_start
    FROM public.subscriptions s
   WHERE s.user_id = p_user AND s.plan_code = p_from_plan
   ORDER BY s.current_period_end DESC, s.id DESC
   LIMIT 1;
  SELECT true, lc.id, lc.kept_media_ids, lc.kept_conversation_ids, lc.hide_until
    INTO v_choice, v_choice_id, v_media, v_convs, v_until
    FROM public.lapse_choices lc
   WHERE lc.user_id = p_user AND lc.from_plan = p_from_plan AND lc.saved_at IS NOT NULL
     AND lc.subscription_id = v_sub AND lc.saved_at >= v_period_start AND NOT v_paid
   ORDER BY lc.saved_at DESC, lc.id DESC
   LIMIT 1;
  v_choice := coalesce(v_choice, false);
  -- P-1378 (TRX-1153; GAP-MOD10-43): rule 10 hides the extras for lapse.hide_extras_days from the
  -- lapse, with or without a saved choice; at most 90 days, the lapse_choices CHECK's ceiling.
  IF v_choice AND public.lapse_hide_end(now()) IS NOT NULL THEN
    v_until := public.lapse_hide_end(now());
    -- The choice is re-stamped at the lapse: its hide ends with the media's, and the CHECK
    -- (hide_until within 90 days of created_at) holds. In place, so a second refresh in the same
    -- lapse adds no row; lapse.purge then keeps the choice 90 days after the real end.
    UPDATE public.lapse_choices SET hide_until = v_until, created_at = now() WHERE id = v_choice_id;
  ELSIF v_choice AND v_until <= now() THEN
    -- P-1398: the key is missing and the choice's own end has passed; as without a choice, the
    -- extras are hidden with no end rather than an end that lets lapse.purge delete them at once.
    v_until := NULL;
    RAISE WARNING 'lapse.hide_extras_days is missing: extras hidden without an end (P-0820)';
  END IF;
  IF NOT v_choice AND v_paid THEN
    v_media := '{}';
    v_convs := '{}';
    v_until := NULL;
  ELSIF NOT v_choice THEN
    v_media := '{}';
    v_convs := '{}';
    v_until := public.lapse_hide_end(now());
    IF v_until IS NULL THEN
      RAISE WARNING 'lapse.hide_extras_days is missing: extras hidden without an end (P-0820)';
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
COMMENT ON FUNCTION apply_plan_lapse(uuid, plan_t, member_role_t) IS 'P-0820 (TRX-595): on a plan drop, hides the photos and clips and makes read-only the conversations above the new role''s limits, keeping the saved BL6 choice or the defaults (lowest position; most recent activity); the main photo always stays. P-1378 (TRX-1153): the hide runs lapse.hide_extras_days (1 to 90 days) from the lapse, and a saved choice is re-stamped at the lapse. P-1398 (TRX-1173): the choice is the latest saved for the lapsing subscription''s current period, whatever its hide_until. Called only from refresh_member_role().';
