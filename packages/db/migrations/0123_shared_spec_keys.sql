-- 0123 · MOD-04-DB-followup-shared-spec-keys (P-0463; TRX-306): GAP-MOD04-18 part (2). Phase:
-- expand. One function is added; nothing is dropped or changed.
--
-- Migration 0077 (TRX-252) made other members' answers in consent-gated sets (faith, genotype)
-- unreadable through profile_answers, so the three readers of shared specs (the spec profile's
-- sharedSpecKeys, the likes list's specs order and the match view's shared specs) never saw a
-- shared consent-gated answer. The coordinator's 12 Dec 2026 ruling shows one while both members
-- hold that consent now.
--
-- shared_spec_keys(viewer, target) returns the keys (`<set_key>:<option_key>`) of the answers both
-- members hold, as the readers compute them today, now read with the owner's rights:
--   * the viewer's answers that the target also holds, never a prefer-not-to-say option;
--   * a set that needs no consent only when it is shown on the profile (show_on_profile), exactly
--     what 0077's cross-member read lets the readers see today;
--   * a set that needs consent (faith, genotype) only while both members' latest consent of its
--     kind is a grant (has_current_consent(), migration 0054). Such sets are not shown on the
--     profile (show_on_profile false, premium rules P3), so that flag does not apply to them: the
--     shared spec is the ruled exception, shown only under both consents (the application's
--     visibleSpecKeys() checks the same consents again);
--   * only for a target the viewer may see: not the viewer, the profile not hidden, the account
--     active and no block either way (member_profile_shown() of 0077, with the viewer named).
--     Otherwise the result is empty, so a blocked or hidden member cannot be probed through it.
-- The order is the readers' (set key, option sort, option key). The caller is checked with the
-- 0007 actor guard: with a member context the viewer must be the acting member.
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: the EXECUTE grant (app_api only; the worker
--     reads no shared spec) lives there.
--   * Safe to run a second time (CREATE OR REPLACE).

CREATE OR REPLACE FUNCTION shared_spec_keys(p_viewer uuid, p_target uuid)
RETURNS text[] LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  -- 0007 actor guard (see the header of 0007).
  IF app_current_user_id() IS NOT NULL THEN
    IF p_viewer IS DISTINCT FROM app_current_user_id() THEN
      RAISE EXCEPTION 'actor mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (pg_has_role(session_user, current_user, 'MEMBER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  -- Only a target the viewer may see: not the viewer, not hidden, active, no block either way.
  IF p_viewer IS NULL OR p_target IS NULL OR p_target = p_viewer
     OR NOT EXISTS (SELECT 1 FROM profiles p JOIN users u ON u.id = p.user_id
                     WHERE p.user_id = p_target AND NOT p.is_hidden AND u.status = 'active')
     OR is_blocked_pair(p_viewer, p_target)
  THEN
    RETURN '{}'::text[];
  END IF;
  RETURN ARRAY(
    SELECT mine.set_key || ':' || o.key
      FROM profile_answers mine
      JOIN profile_answers theirs ON theirs.option_id = mine.option_id AND theirs.user_id = p_target
      JOIN options o ON o.id = mine.option_id
      JOIN option_sets s ON s.key = mine.set_key
     WHERE mine.user_id = p_viewer
       AND NOT o.is_prefer_not_to_say
       -- A set without consent: only one shown on the profile, as 0077's cross-member read.
       AND ((s.needs_consent IS NULL AND s.show_on_profile)
            -- A set that needs consent: only while both members hold that consent now.
            OR (s.needs_consent IS NOT NULL
                AND has_current_consent(p_viewer, s.needs_consent)
                AND has_current_consent(p_target, s.needs_consent)))
     ORDER BY mine.set_key, o.sort, o.key);
END $$;
COMMENT ON FUNCTION shared_spec_keys(uuid, uuid) IS 'The keys (set_key:option_key) of the answers p_viewer and p_target both hold, never prefer-not-to-say: in sets without consent that are shown on the profile, and in sets that need consent only while both members hold that consent now. Empty unless p_target is another member p_viewer may see (not hidden, active, no block either way). 0007 actor guard. Migration 0123 (TRX-306, GAP-MOD04-18).';
REVOKE ALL ON FUNCTION shared_spec_keys(uuid, uuid) FROM PUBLIC;
