-- 0370 · MOD-10 (P-1378; TRX-1153; closes GAP-MOD10-43): a lapse hides the extras for
-- `lapse.hide_extras_days` from the lapse, whether or not the member saved a BL6 choice. Phase:
-- expand; one function added, one function body redefined.
--
-- Rule 10 hides the photos, clips and conversations above the lower plan's limits for
-- `lapse.hide_extras_days` after the lapse. Since 0232 (P-0820) every lapse goes through
-- apply_plan_lapse() in refresh_member_role(). With a saved choice it hid them only until the
-- choice's own `hide_until`, which the `lapse_choices` CHECK holds to 90 days from when the choice
-- was written (P-0514 caps it so): a member who saved 80 days before the lapse got 10 days. Now
-- (coordinator, 31 Dec 2026, option A):
--
--   * With a saved choice the hide ends at the lapse + `lapse.hide_extras_days`, as without one,
--     and the choice row is re-stamped at the lapse (`hide_until` = that end, `created_at` = now),
--     so its CHECK holds and `lapse.purge` keeps the choice 90 days after the real end. The row
--     is updated in place: a second refresh in the same lapse adds nothing.
--   * The period is capped at 90 days (LEAST(key, 90)), the CHECK's own ceiling, in both cases, so
--     an admin value above 90 cannot fail a lapse. The key is seeded at 90.
--   * Missing key: unchanged (a choice keeps its own end; without one the extras are hidden with
--     no end and a warning).
-- The end is computed in one place, `lapse_hide_end(from)`: `from` + the key's days, held to 1 to
-- 90 (GREATEST(LEAST(key, 90), 1): a 0 or negative value would end the hide at once and let
-- lapse.purge delete the extras; review of #1312), null while the key is missing. apply_plan_lapse() calls it with now(), the lapse; the member API's
-- BL6 read calls it with the period end, so the date a member sees before the lapse is the one
-- the lapse sets (coordinator, 31 Dec 2026; P-1380). SECURITY DEFINER with search_path pinned,
-- PUBLIC revoked, EXECUTE for app_api in roles.sql.
-- Everything else in apply_plan_lapse() is 0232's, unchanged.
--
-- Run notes
--   * Safe on a live database: the function is replaced in one statement; no row changes until
--     the next lapse.
--   * Down: re-run 0232's definition of apply_plan_lapse().

CREATE OR REPLACE FUNCTION lapse_hide_end(p_from timestamptz)
RETURNS timestamptz LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_days jsonb;
BEGIN
  SELECT rc.value INTO v_days FROM public.remote_config rc WHERE rc.key = 'lapse.hide_extras_days';
  IF p_from IS NULL OR v_days IS NULL OR jsonb_typeof(v_days) <> 'number' THEN
    RETURN NULL;
  END IF;
  RETURN p_from + make_interval(days => GREATEST(LEAST((v_days #>> '{}')::int, 90), 1));
END $$;
REVOKE ALL ON FUNCTION lapse_hide_end(timestamptz) FROM PUBLIC;
COMMENT ON FUNCTION lapse_hide_end(timestamptz) IS 'P-1378 (TRX-1153): when a lapse''s hide ends, p_from + lapse.hide_extras_days held to 1..90 days (90: the lapse_choices CHECK''s ceiling; 1: never at once); null while the key is missing. Used by apply_plan_lapse() (from the lapse) and the member API''s BL6 read (from the period end).';

CREATE OR REPLACE FUNCTION apply_plan_lapse(p_user uuid, p_from_plan plan_t, p_role member_role_t)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_choice boolean := false; v_media uuid[] := '{}'; v_convs uuid[] := '{}';
        v_until timestamptz; v_limit jsonb; v_max int; v_kind text; v_paid boolean;
        v_choice_id uuid;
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
  SELECT true, lc.id, lc.kept_media_ids, lc.kept_conversation_ids, lc.hide_until
    INTO v_choice, v_choice_id, v_media, v_convs, v_until
    FROM public.lapse_choices lc
   WHERE lc.user_id = p_user AND lc.from_plan = p_from_plan AND lc.saved_at IS NOT NULL
     AND lc.hide_until > now() AND NOT v_paid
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
COMMENT ON FUNCTION apply_plan_lapse(uuid, plan_t, member_role_t) IS 'P-0820 (TRX-595): on a plan drop, hides the photos and clips and makes read-only the conversations above the new role''s limits, keeping the saved BL6 choice or the defaults (lowest position; most recent activity); the main photo always stays. P-1378 (TRX-1153): the hide runs lapse.hide_extras_days (at most 90) from the lapse, and a saved choice is re-stamped at the lapse. Called only from refresh_member_role().';
