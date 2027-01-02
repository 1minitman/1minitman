-- 0386 · P-1483 (TRX-1258; GAP-MOD09-103; coordinator, 2 Jan 2027): a warning's own member text.
-- Phase: expand; one nullable column on decision_reasons and its seed, nothing else.
--
-- A warning shows the member the reason's `member_message_key`, the text written for a sanction
-- that restricts the account, so a warning read as a limit ("Your account is limited…"). A reason
-- now also names the text a warning under it shows:
--
--   decision_reasons.member_warning_key   text, nullable
--     The i18n key a warning under this reason shows the member (account status `warnings[]`);
--     null where none is set, and then the member app shows its general warning line. Admins set
--     it in A16 as they set member_message_key (catalogue keys only; admins never write words for
--     the member). Same key shape as member_message_key's API check.
--
-- Seed: every non-permanent sanction reason with a member text gets a warning key of its own,
-- `sanction.warning.<the member text key without "sanction.">`, so the two money reasons share
-- one as they share their member text: 10 reasons, 9 keys. `no_breach` (no member text) and the
-- `minor` category (its text closes the account; an under-18 member is never warned) stay null.
-- The keys' English is ours, in the bundle as placeholders under GAP-MOD09-94 (member copy is
-- the owner's), as the member texts are.
--
-- Run notes
--   * decision_reasons' grants are table-level (roles.sql): no role change.
--   * After this file, regenerate the migrations manifest.
--   * Down: ALTER TABLE decision_reasons DROP COLUMN member_warning_key.

ALTER TABLE decision_reasons ADD COLUMN IF NOT EXISTS member_warning_key text;

ALTER TABLE decision_reasons DROP CONSTRAINT IF EXISTS decision_reasons_member_warning_key_check;
ALTER TABLE decision_reasons
  ADD CONSTRAINT decision_reasons_member_warning_key_check
    CHECK (member_warning_key IS NULL OR member_warning_key ~ '^[a-z][a-z0-9_.]{2,99}$');

COMMENT ON COLUMN decision_reasons.member_warning_key IS 'The i18n key a warning under this reason shows the member (account status warnings[]); null: the app shows its general warning line. Set in A16 like member_message_key (catalogue keys only). P-1483, TRX-1258.';

UPDATE decision_reasons
   SET member_warning_key = 'sanction.warning.' || substr(member_message_key, length('sanction.') + 1)
 WHERE domain = 'sanction'
   AND NOT is_permanent
   AND category <> 'minor'
   AND member_message_key LIKE 'sanction.%'
   AND member_warning_key IS NULL;
