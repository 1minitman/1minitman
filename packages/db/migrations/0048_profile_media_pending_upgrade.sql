-- MOD-04-DB-01 (P-0382; TRX-068; GAP-MOD04-02, decided 26 Nov 2026).
--
-- An upgrade flow (P4, GD4) takes media up to the target plan's cap before payment. TRX-068:
-- what is above the current cap is stored and kept hidden with the reason `pending_upgrade`
-- until the role changes, like a lapsed plan's extras (`plan_lapsed`). The CHECK on
-- `profile_media.hidden_reason` therefore gains that value. The DDL is GAP-MOD04-02's.
--
-- The rule that the main photo is never hidden (`NOT is_main OR … hidden_reason IS NULL`) is a
-- separate CHECK and is unchanged: a pending extra is never the main photo.
--
-- Run notes
--   * Safe on a live database: the new CHECK only allows more, and the existing rows already
--     meet it (Postgres checks them while holding the table's lock; the table holds no member
--     traffic before launch).

ALTER TABLE profile_media
  DROP CONSTRAINT profile_media_hidden_reason_check,
  ADD CONSTRAINT profile_media_hidden_reason_check
    CHECK (hidden_reason IN ('plan_lapsed', 'moderation', 'member', 'pending_upgrade'));
