-- 0056 · MOD-04-API-followup-main-photo-hide-reason (P-0398; TRX-212; GAP-MOD04-16, coordinator
-- 12 Dec 2026): a profile hidden because its main photo was hidden has its own reason.
--
-- Rule 18: an admin who hides a main photo hides the profile instead, "until a new main photo
-- passes". Until now the profile was hidden with `restricted`, the reason MOD-05 sanctions use, so
-- lifting it on a new main photo could have lifted a sanction. `main_photo` is that hide alone: A13
-- sets it only on a profile that is not hidden already, and A13's approval of a main photo clears
-- only `main_photo`, never `restricted` or any other reason.
--
-- Run notes
--   * Safe on a live database: the new CHECK only allows more, and existing rows already meet it
--     (Postgres checks them while holding the table's lock; no member traffic before launch).
--   * Safe to run a second time.

ALTER TABLE profiles
  DROP CONSTRAINT IF EXISTS profiles_hidden_reason_check,
  ADD CONSTRAINT profiles_hidden_reason_check
    CHECK (hidden_reason IN ('member_break', 'deletion_pending', 'restricted', 'suspended', 'banned',
                             'unverified_consent', 'age_check', 'main_photo'));
