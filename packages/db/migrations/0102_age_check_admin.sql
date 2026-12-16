-- 0102 · MOD-09-API-06b (P-0490; TRX-282; GAP-MOD09-06, GAP-MOD09-45 to GAP-MOD09-49;
-- coordinator 14 Dec 2026; owner decision 14 Dec 2026, relayed by api-coordinator, for points 1 to 3).
-- Phase: expand. What the console's age check needs: its document
-- permission, its period key, its reason domain, the member's message key, and the visibility
-- guard that keeps a possible minor hidden until a check passes.
--
-- 1. Permission (GAP-MOD09-45): `age_checks.view_document` opens the ID document a member sent.
--    These may be minors' ID documents, so the key is its own (not `conversations.read_reported`):
--    sensitive, a reason and a fresh MFA (step-up) every time. Held by `super_admin` (rule 25:
--    it holds every permission) and `trust_safety_lead`, as the owner decided.
--
-- 2. Period (GAP-MOD09-46): `cases.age_check_due_days` sets `due_at`; the owner set 7 days. Should
--    it ever be cleared (JSON null), the console's request answers 503 `dependency_unavailable`.
--
-- 3. Reasons (GAP-MOD09-47): `decision_reasons` gains the domain `age_check`, with the owner's two
--    codes, `possible_minor` and `age_unclear`. Their copy keys follow the other domains
--    (`reason.<domain>.<code>` for the console label, `age_check.<code>` for the member's text);
--    the English copy for them is not written yet (owner copy item). With no active code the
--    request answers 503.
--
-- 4. Member message (GAP-MOD09-48): `age_verification_requests.member_message_key`, the fixed
--    text the member is shown (admins never write words for the member). The member template
--    that tells them is still missing (gap).
--
-- 5. Visibility guard (GAP-MOD09-49): every reader of a profile's visibility reads
--    `profiles.is_hidden` (the profiles_read policy, the pool count, the deck and spec reads, the
--    partial indexes), so the guard sits on the write: while the member's newest age check is
--    open, expired or failed, an UPDATE that would show the profile keeps it hidden with reason
--    `age_check`. A main-photo approval, a lifted sanction or the member's own unhide all stop
--    here; only a `passed` decision (audited, by a moderator) lets the profile show again.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse the new row (as for 0007).
--   * Catalogue rows, a nullable column, a widened CHECK and a trigger: no table rewrite.
--   * Safe to run a second time.
--   * Down: drop the trigger and its function, the column, the key, the permission and its grants,
--     and the two age_check reasons; put the CHECK back without `age_check`.

-- 1 ------------------------------------------------------------------------------------------
INSERT INTO admin_permissions
  (key, domain, description, is_sensitive, requires_reason, requires_approval, requires_reauth)
VALUES
  ('age_checks.view_document', 'safety', 'Open the ID document a member sent for an age check',
   true, true, false, true)
ON CONFLICT (key) DO NOTHING;

INSERT INTO admin_role_permissions (role_id, permission_key)
SELECT id, 'age_checks.view_document' FROM admin_roles WHERE key IN ('super_admin', 'trust_safety_lead')
ON CONFLICT DO NOTHING;

-- 2 ------------------------------------------------------------------------------------------
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, unit, group_key) VALUES
  ('cases.age_check_due_days', '7', 'int', 'Days a member has to send an ID after an age check is asked for', false, 'OD-33', 'days', 'safety')
ON CONFLICT (key) DO NOTHING;

-- 3 ------------------------------------------------------------------------------------------
ALTER TABLE decision_reasons
  DROP CONSTRAINT IF EXISTS decision_reasons_domain_check,
  ADD CONSTRAINT decision_reasons_domain_check
    CHECK (domain IN ('sanction', 'badge_fix', 'badge_not_approved', 'media_reject', 'age_check'));

INSERT INTO decision_reasons (domain, code, category, label_key, member_message_key, is_permanent, sort) VALUES
  ('age_check', 'possible_minor', NULL, 'reason.age_check.possible_minor', 'age_check.possible_minor', false, 1),
  ('age_check', 'age_unclear',    NULL, 'reason.age_check.age_unclear',    'age_check.age_unclear',    false, 2)
ON CONFLICT (domain, code) DO NOTHING;

-- 4 ------------------------------------------------------------------------------------------
ALTER TABLE age_verification_requests ADD COLUMN IF NOT EXISTS member_message_key text;
COMMENT ON COLUMN age_verification_requests.member_message_key IS 'The fixed text the member is shown for this request (a decision_reasons member_message_key of domain age_check). GAP-MOD09-48, migration 0102.';

-- 5 ------------------------------------------------------------------------------------------
-- The age-check visibility guard (GAP-MOD09-49). Owner-defined with a pinned search path, so
-- every login and definer that writes `profiles` passes through it, and it reads the requests
-- whatever the writer may read.
CREATE OR REPLACE FUNCTION profiles_age_check_visibility_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.is_hidden AND NOT NEW.is_hidden AND (
       SELECT r.status FROM age_verification_requests r
        WHERE r.user_id = NEW.user_id
        ORDER BY r.created_at DESC, r.id DESC
        LIMIT 1) IN ('open', 'expired', 'failed') THEN
    NEW.is_hidden := true;
    NEW.hidden_reason := 'age_check';
  END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION profiles_age_check_visibility_guard() FROM PUBLIC;
COMMENT ON FUNCTION profiles_age_check_visibility_guard() IS 'Age-check visibility guard (GAP-MOD09-49, TRX-282, migration 0102): while the member''s newest age_verification_requests row is open, expired or failed, an update that would show the profile keeps it hidden with reason age_check. Only a passed decision lets it show.';

DROP TRIGGER IF EXISTS trg_profiles_age_check_visibility ON profiles;
CREATE TRIGGER trg_profiles_age_check_visibility
  BEFORE UPDATE OF is_hidden ON profiles
  FOR EACH ROW EXECUTE FUNCTION profiles_age_check_visibility_guard();
