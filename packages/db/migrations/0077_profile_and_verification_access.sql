-- 0077 · MOD-04-06-DB-followup-access-hardening (P-0461; TRX-252): member-scoped row policies on
-- the MOD-04 profile-detail tables and the MOD-06 verification tables, as ruled by api-coordinator
-- on 12 Dec 2026. Phase: expand. Nothing is dropped; policies, three bounds triggers, two functions
-- and (in roles/roles.sql) member column grants are added.
--
-- 1. A member reads and writes only their own rows of profile_answers, media_assets,
--    profile_media, prompt_answers, partner_preferences, profile_languages, profile_vibes,
--    nickname_history, face_templates, badge_applications, liveness_sessions and
--    verification_records. Each table gets one policy per command a member store performs
--    (SELECT, INSERT, UPDATE, DELETE), never FOR ALL, so a command no store performs stays closed.
--    As in the baseline (section 22), RLS is enabled without FORCE: the owner runs migrations, and
--    app_worker, app_admin_api and app_backup hold BYPASSRLS, so the worker and the console are
--    unaffected.
-- 2. Other members' rows are readable only where the product shows them, and only for a profile
--    the reader may see (member_profile_shown(): a member context, the profile not hidden, the
--    account active, no block either way, as the discovery readers filter):
--      * profile_media rows that are not hidden, and the media_assets they or an approved prompt
--        answer point at, while the asset is active, approved and not deleted (cards, spec
--        profiles, match and likes lists, the chat list's photo);
--      * approved, live prompt_answers;
--      * profile_vibes (the spec profile's interests);
--      * profile_answers of the sets shown on the profile that need no consent (shared specs).
--        Sets that need consent (faith, genotype) are never readable across members through the
--        table; the pool count reads them only through dealbreaker_match_count() below.
--      * nickname_history rows still held, which the nickname-change check reads.
-- 3. Bounds on what a member writes. The columns a member may write are column grants in
--    roles/roles.sql. The row checks here keep user_id the member's own and tie references to
--    the member's own rows: a slot or a voice answer points only at the member's own media, an
--    upload's storage key is the member's own path, a held nickname is the member's current one,
--    a verification record names only the member's own application, and a badge application
--    names only a succeeded Black Badge purchase of the member. A badge application is changed by
--    the member only while it is open, and only into draft, needs_fix or submitted. Three triggers
--    bound the review columns a member store changes:
--      * media_assets: status moves only from quarantine to processing, and face_match only to
--        manual_review;
--      * prompt_answers: moderation_status only back to pending, moderation_labels only back to
--        empty, transcript only to null, removed_by_kind only to member or null;
--      * badge_applications: status only from draft or needs_fix to submitted.
--    face_templates: a member reads their own row and marks it deleted (PM4); a template retained
--    for a ban is outside the update policy.
-- 4. dealbreaker_match_count(viewer, candidates) counts how many of the candidates meet every
--    deal-breaker the viewer saved, a sensitive answer counting only under the candidate's current
--    consent. It returns a count, never an answer, and checks its caller as the 0007 matching
--    functions do. Until the pool count calls it (P-0463), the count's direct read of other
--    members' answers sees no consent-gated set, so such a deal-breaker matches nobody (fails
--    closed).
--
-- Run notes
--   * Run `pnpm db:roles` straight after this file: the member column grants and the EXECUTE
--     grants of the two functions live there and are applied on every run.
--   * Every statement is safe to run a second time.

-- ---------------------------------------------------------------------------------------------
-- Shared visibility check for the cross-member read policies.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION member_profile_shown(p_owner uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT app_current_user_id() IS NOT NULL
     AND EXISTS (SELECT 1 FROM profiles p JOIN users u ON u.id = p.user_id
                  WHERE p.user_id = p_owner AND NOT p.is_hidden AND u.status = 'active')
     AND NOT is_blocked_pair(app_current_user_id(), p_owner)
$$;
COMMENT ON FUNCTION member_profile_shown(uuid) IS 'True when the acting member (app.user_id) may see the profile of p_owner: a member context is set, the profile is not hidden, the account is active and there is no block either way. Runs with the caller''s rights; used by the cross-member read policies of migration 0077 (TRX-252).';
REVOKE EXECUTE ON FUNCTION member_profile_shown(uuid) FROM PUBLIC;

ALTER TABLE profile_answers      ENABLE ROW LEVEL SECURITY;
ALTER TABLE media_assets         ENABLE ROW LEVEL SECURITY;
ALTER TABLE profile_media        ENABLE ROW LEVEL SECURITY;
ALTER TABLE prompt_answers       ENABLE ROW LEVEL SECURITY;
ALTER TABLE partner_preferences  ENABLE ROW LEVEL SECURITY;
ALTER TABLE profile_languages    ENABLE ROW LEVEL SECURITY;
ALTER TABLE profile_vibes        ENABLE ROW LEVEL SECURITY;
ALTER TABLE nickname_history     ENABLE ROW LEVEL SECURITY;
ALTER TABLE face_templates       ENABLE ROW LEVEL SECURITY;
ALTER TABLE badge_applications   ENABLE ROW LEVEL SECURITY;
ALTER TABLE liveness_sessions    ENABLE ROW LEVEL SECURITY;
ALTER TABLE verification_records ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------------------------
-- MOD-04 · profile_answers: own rows (the answer sets are replaced by delete and insert); shown
-- sets of visible profiles.
-- ---------------------------------------------------------------------------------------------
DROP POLICY IF EXISTS profile_answers_own_read ON profile_answers;
DROP POLICY IF EXISTS profile_answers_shown_read ON profile_answers;
DROP POLICY IF EXISTS profile_answers_own_add ON profile_answers;
DROP POLICY IF EXISTS profile_answers_own_remove ON profile_answers;
CREATE POLICY profile_answers_own_read ON profile_answers FOR SELECT
  USING (user_id = app_current_user_id());
CREATE POLICY profile_answers_shown_read ON profile_answers FOR SELECT
  USING (EXISTS (SELECT 1 FROM option_sets s
                  WHERE s.key = profile_answers.set_key AND s.show_on_profile AND s.needs_consent IS NULL)
         AND member_profile_shown(user_id));
CREATE POLICY profile_answers_own_add ON profile_answers FOR INSERT
  WITH CHECK (user_id = app_current_user_id());
CREATE POLICY profile_answers_own_remove ON profile_answers FOR DELETE
  USING (user_id = app_current_user_id());

-- ---------------------------------------------------------------------------------------------
-- MOD-04 · media_assets: own rows (upload, re-declare, processing, soft delete, restore, review
-- request); other members' active approved media on a shown slot or an approved prompt answer.
-- No member DELETE: the purge is the worker's.
-- ---------------------------------------------------------------------------------------------
DROP POLICY IF EXISTS media_assets_own_read ON media_assets;
DROP POLICY IF EXISTS media_assets_shown_read ON media_assets;
DROP POLICY IF EXISTS media_assets_own_add ON media_assets;
DROP POLICY IF EXISTS media_assets_own_update ON media_assets;
CREATE POLICY media_assets_own_read ON media_assets FOR SELECT
  USING (user_id = app_current_user_id());
CREATE POLICY media_assets_shown_read ON media_assets FOR SELECT
  USING (status = 'active' AND moderation_status = 'approved' AND deleted_at IS NULL
         AND (EXISTS (SELECT 1 FROM profile_media pm
                       WHERE pm.media_id = media_assets.id AND pm.user_id = media_assets.user_id
                         AND pm.hidden_reason IS NULL)
              OR EXISTS (SELECT 1 FROM prompt_answers pa
                          WHERE pa.media_id = media_assets.id AND pa.user_id = media_assets.user_id
                            AND pa.moderation_status = 'approved' AND pa.removed_at IS NULL))
         AND member_profile_shown(user_id));
-- The upload's object key is the member's own path, as the media store writes it.
CREATE POLICY media_assets_own_add ON media_assets FOR INSERT
  WITH CHECK (user_id = app_current_user_id()
              AND storage_key = 'u/' || user_id::text || '/' || id::text);
CREATE POLICY media_assets_own_update ON media_assets FOR UPDATE
  USING (user_id = app_current_user_id()) WITH CHECK (user_id = app_current_user_id());

CREATE OR REPLACE FUNCTION media_assets_member_bounds() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF NEW.status IS DISTINCT FROM OLD.status
       AND NOT (OLD.status = 'quarantine' AND NEW.status = 'processing') THEN
      RAISE EXCEPTION 'media status is set by processing and review' USING ERRCODE = '42501';
    END IF;
    IF NEW.face_match IS DISTINCT FROM OLD.face_match AND NEW.face_match <> 'manual_review' THEN
      RAISE EXCEPTION 'face match is set by processing and review' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END $$;
COMMENT ON FUNCTION media_assets_member_bounds() IS 'BEFORE UPDATE on media_assets: with a member context, status moves only from quarantine to processing and face_match only to manual_review; processing and review set the rest. Migration 0077 (TRX-252).';
REVOKE EXECUTE ON FUNCTION media_assets_member_bounds() FROM PUBLIC;
DROP TRIGGER IF EXISTS trg_media_member_bounds ON media_assets;
CREATE TRIGGER trg_media_member_bounds BEFORE UPDATE ON media_assets
  FOR EACH ROW EXECUTE FUNCTION media_assets_member_bounds();

-- ---------------------------------------------------------------------------------------------
-- MOD-04 · profile_media: own slots (the store rewrites a kind by delete and insert); other
-- members' slots that are not hidden. A slot points only at the member's own media.
-- ---------------------------------------------------------------------------------------------
DROP POLICY IF EXISTS profile_media_own_read ON profile_media;
DROP POLICY IF EXISTS profile_media_shown_read ON profile_media;
DROP POLICY IF EXISTS profile_media_own_add ON profile_media;
DROP POLICY IF EXISTS profile_media_own_remove ON profile_media;
CREATE POLICY profile_media_own_read ON profile_media FOR SELECT
  USING (user_id = app_current_user_id());
CREATE POLICY profile_media_shown_read ON profile_media FOR SELECT
  USING (hidden_reason IS NULL AND member_profile_shown(user_id));
CREATE POLICY profile_media_own_add ON profile_media FOR INSERT
  WITH CHECK (user_id = app_current_user_id()
              AND EXISTS (SELECT 1 FROM media_assets m
                           WHERE m.id = profile_media.media_id AND m.user_id = app_current_user_id()));
CREATE POLICY profile_media_own_remove ON profile_media FOR DELETE
  USING (user_id = app_current_user_id());

-- ---------------------------------------------------------------------------------------------
-- MOD-04 · prompt_answers: own answers; other members' approved live answers. The member updates
-- a live answer or one they removed themselves, never one removed by review. A voice answer
-- points only at the member's own media.
-- ---------------------------------------------------------------------------------------------
DROP POLICY IF EXISTS prompt_answers_own_read ON prompt_answers;
DROP POLICY IF EXISTS prompt_answers_shown_read ON prompt_answers;
DROP POLICY IF EXISTS prompt_answers_own_add ON prompt_answers;
DROP POLICY IF EXISTS prompt_answers_own_update ON prompt_answers;
CREATE POLICY prompt_answers_own_read ON prompt_answers FOR SELECT
  USING (user_id = app_current_user_id());
CREATE POLICY prompt_answers_shown_read ON prompt_answers FOR SELECT
  USING (moderation_status = 'approved' AND removed_at IS NULL AND member_profile_shown(user_id));
CREATE POLICY prompt_answers_own_add ON prompt_answers FOR INSERT
  WITH CHECK (user_id = app_current_user_id()
              AND (media_id IS NULL
                   OR EXISTS (SELECT 1 FROM media_assets m
                               WHERE m.id = prompt_answers.media_id AND m.user_id = app_current_user_id())));
CREATE POLICY prompt_answers_own_update ON prompt_answers FOR UPDATE
  USING (user_id = app_current_user_id() AND (removed_at IS NULL OR removed_by_kind = 'member'))
  WITH CHECK (user_id = app_current_user_id()
              AND (media_id IS NULL
                   OR EXISTS (SELECT 1 FROM media_assets m
                               WHERE m.id = prompt_answers.media_id AND m.user_id = app_current_user_id())));

CREATE OR REPLACE FUNCTION prompt_answers_member_bounds() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    IF NEW.moderation_status IS DISTINCT FROM OLD.moderation_status AND NEW.moderation_status <> 'pending' THEN
      RAISE EXCEPTION 'moderation status is set by review' USING ERRCODE = '42501';
    END IF;
    IF NEW.moderation_labels IS DISTINCT FROM OLD.moderation_labels AND NEW.moderation_labels <> '{}'::jsonb THEN
      RAISE EXCEPTION 'moderation labels are set by review' USING ERRCODE = '42501';
    END IF;
    IF NEW.transcript IS DISTINCT FROM OLD.transcript AND NEW.transcript IS NOT NULL THEN
      RAISE EXCEPTION 'the transcript is set by processing' USING ERRCODE = '42501';
    END IF;
    IF NEW.removed_by_kind IS DISTINCT FROM OLD.removed_by_kind
       AND NEW.removed_by_kind IS DISTINCT FROM 'member' AND NEW.removed_by_kind IS NOT NULL THEN
      RAISE EXCEPTION 'a member removes only as the member' USING ERRCODE = '42501';
    END IF;
    -- Changed content goes back to review: pending, with no labels.
    IF (NEW.prompt_id, NEW.kind, NEW.text_answer, NEW.media_id, NEW.voice_duration_ms)
         IS DISTINCT FROM (OLD.prompt_id, OLD.kind, OLD.text_answer, OLD.media_id, OLD.voice_duration_ms)
       AND (NEW.moderation_status <> 'pending' OR NEW.moderation_labels <> '{}'::jsonb) THEN
      RAISE EXCEPTION 'changed content is reviewed again' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END $$;
COMMENT ON FUNCTION prompt_answers_member_bounds() IS 'BEFORE UPDATE on prompt_answers: with a member context, moderation_status changes only back to pending, moderation_labels only back to empty, transcript only to null and removed_by_kind only to member or null, and changed content (prompt, kind, text, media, duration) is pending with no labels; review and processing set the rest. Migration 0077 (TRX-252).';
REVOKE EXECUTE ON FUNCTION prompt_answers_member_bounds() FROM PUBLIC;
DROP TRIGGER IF EXISTS trg_prompt_answers_member_bounds ON prompt_answers;
CREATE TRIGGER trg_prompt_answers_member_bounds BEFORE UPDATE ON prompt_answers
  FOR EACH ROW EXECUTE FUNCTION prompt_answers_member_bounds();

-- ---------------------------------------------------------------------------------------------
-- MOD-04 · partner_preferences (one row per member, upserted), profile_languages and
-- profile_vibes (replaced by delete and insert): own rows; other members' vibes on a shown
-- profile (the spec profile's interests).
-- ---------------------------------------------------------------------------------------------
DROP POLICY IF EXISTS partner_preferences_own_read ON partner_preferences;
DROP POLICY IF EXISTS partner_preferences_own_add ON partner_preferences;
DROP POLICY IF EXISTS partner_preferences_own_update ON partner_preferences;
CREATE POLICY partner_preferences_own_read ON partner_preferences FOR SELECT
  USING (user_id = app_current_user_id());
CREATE POLICY partner_preferences_own_add ON partner_preferences FOR INSERT
  WITH CHECK (user_id = app_current_user_id());
CREATE POLICY partner_preferences_own_update ON partner_preferences FOR UPDATE
  USING (user_id = app_current_user_id()) WITH CHECK (user_id = app_current_user_id());

DROP POLICY IF EXISTS profile_languages_own_read ON profile_languages;
DROP POLICY IF EXISTS profile_languages_own_add ON profile_languages;
DROP POLICY IF EXISTS profile_languages_own_remove ON profile_languages;
CREATE POLICY profile_languages_own_read ON profile_languages FOR SELECT
  USING (user_id = app_current_user_id());
CREATE POLICY profile_languages_own_add ON profile_languages FOR INSERT
  WITH CHECK (user_id = app_current_user_id());
CREATE POLICY profile_languages_own_remove ON profile_languages FOR DELETE
  USING (user_id = app_current_user_id());

DROP POLICY IF EXISTS profile_vibes_own_read ON profile_vibes;
DROP POLICY IF EXISTS profile_vibes_shown_read ON profile_vibes;
DROP POLICY IF EXISTS profile_vibes_own_add ON profile_vibes;
DROP POLICY IF EXISTS profile_vibes_own_remove ON profile_vibes;
CREATE POLICY profile_vibes_own_read ON profile_vibes FOR SELECT
  USING (user_id = app_current_user_id());
CREATE POLICY profile_vibes_shown_read ON profile_vibes FOR SELECT
  USING (member_profile_shown(user_id));
CREATE POLICY profile_vibes_own_add ON profile_vibes FOR INSERT
  WITH CHECK (user_id = app_current_user_id());
CREATE POLICY profile_vibes_own_remove ON profile_vibes FOR DELETE
  USING (user_id = app_current_user_id());

-- ---------------------------------------------------------------------------------------------
-- MOD-04 · nickname_history: own rows. Whether a nickname is still held by another member is
-- answered by nickname_is_held() (heldByOther). A member adds only their current nickname, as the
-- change does before it renames.
-- ---------------------------------------------------------------------------------------------
DROP POLICY IF EXISTS nickname_history_own_read ON nickname_history;
DROP POLICY IF EXISTS nickname_history_held_read ON nickname_history;
DROP POLICY IF EXISTS nickname_history_own_add ON nickname_history;
CREATE POLICY nickname_history_own_read ON nickname_history FOR SELECT
  USING (user_id = app_current_user_id());
CREATE POLICY nickname_history_own_add ON nickname_history FOR INSERT
  WITH CHECK (user_id = app_current_user_id()
              AND nickname = (SELECT p.nickname FROM profiles p WHERE p.user_id = app_current_user_id()));

CREATE OR REPLACE FUNCTION nickname_is_held(p_nickname text) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  -- The 0007 actor guard: a member context, or the worker or owner login.
  IF app_current_user_id() IS NULL
     AND NOT (pg_has_role(session_user, current_user, 'MEMBER')
              OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles g WHERE g.rolname = session_user AND g.rolbypassrls)) THEN
    RAISE EXCEPTION 'member context required' USING ERRCODE = '42501';
  END IF;
  RETURN EXISTS (SELECT 1 FROM nickname_history
                  WHERE lower(nickname) = lower(p_nickname)
                    AND user_id IS DISTINCT FROM app_current_user_id()
                    AND held_until > now());
END $$;
COMMENT ON FUNCTION nickname_is_held(text) IS 'True when p_nickname is still held by a member other than the acting member (nickname_history.held_until in the future); returns a boolean only. The nickname change asks it before renaming (heldByOther). Migration 0077 (TRX-252).';
REVOKE ALL ON FUNCTION nickname_is_held(text) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- MOD-06 · face_templates: the member reads their own row and marks it deleted (PM4); a template
-- retained for a ban is outside the update policy. Writes otherwise belong to the worker.
-- ---------------------------------------------------------------------------------------------
DROP POLICY IF EXISTS face_templates_own_read ON face_templates;
DROP POLICY IF EXISTS face_templates_own_withdraw ON face_templates;
CREATE POLICY face_templates_own_read ON face_templates FOR SELECT
  USING (user_id = app_current_user_id());
CREATE POLICY face_templates_own_withdraw ON face_templates FOR UPDATE
  USING (user_id = app_current_user_id() AND NOT retained_for_ban)
  WITH CHECK (user_id = app_current_user_id() AND NOT retained_for_ban);

-- ---------------------------------------------------------------------------------------------
-- MOD-06 · badge_applications: own rows. A member starts a draft, records steps on an open
-- application (the stores lock it FOR UPDATE, which the update policy governs) and submits a draft
-- or a needs-fix one; decisions are the reviewer's and the worker's. A submitted application names
-- a succeeded Black Badge purchase of the member. The status moves only from draft or needs_fix to
-- submitted (trigger below).
-- ---------------------------------------------------------------------------------------------
DROP POLICY IF EXISTS badge_applications_own_read ON badge_applications;
DROP POLICY IF EXISTS badge_applications_own_start ON badge_applications;
DROP POLICY IF EXISTS badge_applications_own_update ON badge_applications;
CREATE POLICY badge_applications_own_read ON badge_applications FOR SELECT
  USING (user_id = app_current_user_id());
CREATE POLICY badge_applications_own_start ON badge_applications FOR INSERT
  WITH CHECK (user_id = app_current_user_id() AND status = 'draft');
CREATE POLICY badge_applications_own_update ON badge_applications FOR UPDATE
  USING (user_id = app_current_user_id() AND status IN ('draft', 'submitted', 'in_review', 'needs_fix'))
  WITH CHECK (user_id = app_current_user_id()
              AND status IN ('draft', 'needs_fix', 'submitted')
              AND (payment_transaction_id IS NULL
                   OR EXISTS (SELECT 1 FROM transactions t JOIN products p ON p.id = t.product_id
                               WHERE t.id = badge_applications.payment_transaction_id
                                 AND t.user_id = app_current_user_id() AND p.code = 'black_badge'
                                 AND t.kind = 'purchase' AND t.status = 'succeeded')));

CREATE OR REPLACE FUNCTION badge_applications_member_bounds() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF app_current_user_id() IS NOT NULL AND NEW.status IS DISTINCT FROM OLD.status
     AND NOT (OLD.status IN ('draft', 'needs_fix') AND NEW.status = 'submitted') THEN
    RAISE EXCEPTION 'a member only submits a draft or a needs-fix application' USING ERRCODE = '42501';
  END IF;
  IF app_current_user_id() IS NOT NULL AND NEW.sla_due_at IS DISTINCT FROM OLD.sla_due_at
     AND NOT (OLD.status IN ('draft', 'needs_fix') AND NEW.status = 'submitted') THEN
    RAISE EXCEPTION 'the review deadline is set with the submit' USING ERRCODE = '42501';
  END IF;
  -- A resubmit clears the review reminder; a member never sets one.
  IF app_current_user_id() IS NOT NULL AND NEW.reminder_sent_at IS DISTINCT FROM OLD.reminder_sent_at
     AND NOT (NEW.reminder_sent_at IS NULL AND OLD.status IN ('draft', 'needs_fix') AND NEW.status = 'submitted') THEN
    RAISE EXCEPTION 'the review reminder is cleared only with the submit' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
COMMENT ON FUNCTION badge_applications_member_bounds() IS 'BEFORE UPDATE on badge_applications: with a member context, the status changes only from draft or needs_fix to submitted, and sla_due_at only with that submit, and reminder_sent_at only cleared with that submit; review and the worker set the rest. Migration 0077 (TRX-252).';
REVOKE EXECUTE ON FUNCTION badge_applications_member_bounds() FROM PUBLIC;
DROP TRIGGER IF EXISTS trg_badge_member_bounds ON badge_applications;
CREATE TRIGGER trg_badge_member_bounds BEFORE UPDATE ON badge_applications
  FOR EACH ROW EXECUTE FUNCTION badge_applications_member_bounds();

-- ---------------------------------------------------------------------------------------------
-- MOD-06 · liveness_sessions and verification_records: own rows. The face check writes the
-- member's session and its result rows in the member's transaction; a record names only the
-- member's own application.
-- ---------------------------------------------------------------------------------------------
DROP POLICY IF EXISTS liveness_sessions_own_read ON liveness_sessions;
DROP POLICY IF EXISTS liveness_sessions_own_add ON liveness_sessions;
DROP POLICY IF EXISTS liveness_sessions_own_update ON liveness_sessions;
CREATE POLICY liveness_sessions_own_read ON liveness_sessions FOR SELECT
  USING (user_id = app_current_user_id());
CREATE POLICY liveness_sessions_own_add ON liveness_sessions FOR INSERT
  WITH CHECK (user_id = app_current_user_id() AND status = 'pending');
CREATE POLICY liveness_sessions_own_update ON liveness_sessions FOR UPDATE
  USING (user_id = app_current_user_id()) WITH CHECK (user_id = app_current_user_id());

CREATE OR REPLACE FUNCTION liveness_sessions_member_bounds() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF app_current_user_id() IS NOT NULL THEN
    -- A result is recorded once: from pending, with its completion time.
    IF NEW.status IS DISTINCT FROM OLD.status
       AND NOT (OLD.status = 'pending' AND NEW.status <> 'pending' AND NEW.completed_at IS NOT NULL) THEN
      RAISE EXCEPTION 'a face check result is recorded once' USING ERRCODE = '42501';
    END IF;
    IF NEW.completed_at IS DISTINCT FROM OLD.completed_at AND NEW.status IS NOT DISTINCT FROM OLD.status THEN
      RAISE EXCEPTION 'the completion time is set with the result' USING ERRCODE = '42501';
    END IF;
    -- Manual review is only ever asked for, never withdrawn.
    IF NEW.sent_to_manual_review IS DISTINCT FROM OLD.sent_to_manual_review AND NOT NEW.sent_to_manual_review THEN
      RAISE EXCEPTION 'manual review is not withdrawn' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END $$;
COMMENT ON FUNCTION liveness_sessions_member_bounds() IS 'BEFORE UPDATE on liveness_sessions: with a member context, the status moves once from pending to a result together with completed_at, and sent_to_manual_review only to true; the worker sets the rest (GAP-MOD06-28 moves result recording to the server). Migration 0077 (TRX-252).';
REVOKE EXECUTE ON FUNCTION liveness_sessions_member_bounds() FROM PUBLIC;
DROP TRIGGER IF EXISTS trg_liveness_member_bounds ON liveness_sessions;
CREATE TRIGGER trg_liveness_member_bounds BEFORE UPDATE ON liveness_sessions
  FOR EACH ROW EXECUTE FUNCTION liveness_sessions_member_bounds();

DROP POLICY IF EXISTS verification_records_own_read ON verification_records;
DROP POLICY IF EXISTS verification_records_own_add ON verification_records;
CREATE POLICY verification_records_own_read ON verification_records FOR SELECT
  USING (user_id = app_current_user_id());
CREATE POLICY verification_records_own_add ON verification_records FOR INSERT
  WITH CHECK (user_id = app_current_user_id()
              AND (badge_application_id IS NULL
                   OR EXISTS (SELECT 1 FROM badge_applications b
                               WHERE b.id = verification_records.badge_application_id
                                 AND b.user_id = app_current_user_id())));

-- ---------------------------------------------------------------------------------------------
-- 4. The deal-breaker pool count, read with the owner's rights behind the 0007 actor guard.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION dealbreaker_match_count(p_viewer uuid, p_candidates uuid[])
RETURNS integer LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_n integer;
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
  SELECT count(*)::int INTO v_n
    FROM (SELECT DISTINCT c FROM unnest(p_candidates) AS c) cand
   WHERE cand.c IS DISTINCT FROM p_viewer
     -- Only profiles the viewer may see: not hidden, active, no block either way.
     AND EXISTS (SELECT 1 FROM profiles p JOIN users u ON u.id = p.user_id
                  WHERE p.user_id = cand.c AND NOT p.is_hidden AND u.status = 'active')
     AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.unblocked_at IS NULL
                      AND ((b.blocker_id = p_viewer AND b.blocked_id = cand.c)
                        OR (b.blocker_id = cand.c AND b.blocked_id = p_viewer)))
     -- Every saved deal-breaker set with options is met by one of the candidate's answers; a set
     -- that needs consent counts only while the candidate's latest consent of its kind is a grant.
     AND NOT EXISTS (
       SELECT 1 FROM partner_preference_sections s
        WHERE s.user_id = p_viewer AND s.is_dealbreaker
          AND EXISTS (SELECT 1 FROM partner_preference_options o
                       WHERE o.user_id = p_viewer AND o.set_key = s.set_key)
          AND NOT EXISTS (
            SELECT 1 FROM profile_answers a
              JOIN partner_preference_options o
                ON o.user_id = p_viewer AND o.set_key = s.set_key AND o.option_id = a.option_id
              JOIN option_sets os ON os.key = a.set_key
             WHERE a.user_id = cand.c
               AND (os.needs_consent IS NULL
                    OR (SELECT r.action = 'granted' FROM consent_records r
                         WHERE r.user_id = cand.c AND r.kind = os.needs_consent
                         ORDER BY r.created_at DESC, r.id DESC LIMIT 1))));
  RETURN v_n;
END $$;
COMMENT ON FUNCTION dealbreaker_match_count(uuid, uuid[]) IS 'How many of p_candidates meet every deal-breaker p_viewer saved (partner_preference_sections with options), counting a consent-gated set only under the candidate''s current consent; hidden, inactive and blocked profiles are not counted. Returns a count, never an answer. 0007 actor guard. Migration 0077 (TRX-252).';
REVOKE EXECUTE ON FUNCTION dealbreaker_match_count(uuid, uuid[]) FROM PUBLIC;
