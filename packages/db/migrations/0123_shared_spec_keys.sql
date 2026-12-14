-- 0123 · MOD-04-DB-followup-shared-spec-keys (P-0463; TRX-306): GAP-MOD04-18 part (2). Phase:
-- expand. One function is added; nothing else is dropped or changed.
--
-- Migration 0077 (TRX-252) made other members' answers in consent-gated sets (faith, genotype)
-- unreadable through profile_answers, so the three readers of shared specs (the spec profile's
-- sharedSpecKeys, the likes list's specs order and the match view's shared specs) never saw a
-- shared consent-gated answer. The coordinator's rulings (12 Dec 2026; privacy ruling on #506,
-- 14 Dec 2026) show one only on the match, and only so that a viewer cannot probe a target's faith
-- or genotype by changing their own answer.
--
-- shared_spec_keys(viewer, target, match DEFAULT NULL) returns the keys (`<set_key>:<option_key>`)
-- of the answers both members hold, read with the owner's rights:
--   * the viewer's answers that the target also holds, never a prefer-not-to-say option;
--   * a set that needs no consent only when it is shown on the profile (show_on_profile), exactly
--     what 0077's cross-member read lets the readers see today; with or without a match;
--   * a set that needs consent (faith, genotype) only when all of these hold:
--       - a match is named, and it is a live full match (kind 'match', never 'maybe'; status
--         'active') between exactly the viewer and the target (user_a, user_b as LEAST, GREATEST);
--         the match view passes its match, the spec profile and the likes list pass none, so they
--         never show such a key;
--       - both members' latest consent of the set's kind is a grant (has_current_consent(), 0054);
--       - the viewer's answer in that set was last changed before the match was created. Answers
--         are written by deleting and re-inserting a changed set (preferences-store
--         replaceAnswers; an unchanged set is left alone), so max(created_at) of the viewer's rows
--         in the set is its last change. A change after the match hides the key for that match for
--         good, even when changed back. The target's own changes do not enter the viewer's rule.
--     Such sets are not shown on the profile (show_on_profile false, premium rules P3), so that
--     flag does not apply to them. The seeded gated sets are single-select (multi_select false):
--     a future multi-select gated set needs its own ruling, since selecting every option before
--     matching would reveal the target's answer;
--   * only for a target the viewer may see: not the viewer, the profile not hidden, the account
--     active and no block either way (member_profile_shown() of 0077, with the viewer named).
--     Otherwise the result is empty, so a blocked or hidden member cannot be probed through it.
-- The order is the readers' (set key, option sort, option key). The caller is checked with the
-- 0007 actor guard: with a member context the viewer must be the acting member.
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: the EXECUTE grant (app_api only; the worker
--     reads no shared spec) lives there.
--   * Safe to run a second time. The two-argument form of an earlier draft of this unmerged file
--     is dropped, so no overload is left beside the three-argument one.

DROP FUNCTION IF EXISTS shared_spec_keys(uuid, uuid);
CREATE OR REPLACE FUNCTION shared_spec_keys(p_viewer uuid, p_target uuid, p_match uuid DEFAULT NULL)
RETURNS text[] LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_matched_at timestamptz;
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
  -- The named match, only when it is a live full match (never a maybe) of exactly these two.
  IF p_match IS NOT NULL THEN
    SELECT m.created_at INTO v_matched_at
      FROM matches m
     WHERE m.id = p_match
       AND m.kind = 'match'
       AND m.status = 'active'
       AND m.user_a = LEAST(p_viewer, p_target) AND m.user_b = GREATEST(p_viewer, p_target);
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
            -- A set that needs consent: on a live full match of the two, both consenting now, and
            -- the viewer's answer unchanged since the match was created.
            OR (s.needs_consent IS NOT NULL
                AND v_matched_at IS NOT NULL
                AND (SELECT max(c.created_at) FROM profile_answers c
                      WHERE c.user_id = p_viewer AND c.set_key = s.key) < v_matched_at
                AND has_current_consent(p_viewer, s.needs_consent)
                AND has_current_consent(p_target, s.needs_consent)))
     ORDER BY mine.set_key, o.sort, o.key);
END $$;
COMMENT ON FUNCTION shared_spec_keys(uuid, uuid, uuid) IS 'The keys (set_key:option_key) of the answers p_viewer and p_target both hold, never prefer-not-to-say: in sets without consent that are shown on the profile; in sets that need consent only for p_match, a live full match (kind match, not maybe) of exactly the two, while both hold that consent now and the viewer''s answer in the set is older than the match. Empty unless p_target is another member p_viewer may see (not hidden, active, no block either way). 0007 actor guard. Migration 0123 (TRX-306, GAP-MOD04-18).';
REVOKE ALL ON FUNCTION shared_spec_keys(uuid, uuid, uuid) FROM PUBLIC;
