-- 0249 · MOD-15-API-06a (P-0854; TRX-628), as ruled by api-coordinator on 22 Dec 2026. Phase:
-- expand; one column, one trigger and one config seed, no new table.
--
-- The A29 collections API (FAQs, press, the journal) needs what the baseline lacks:
--   * `journal_authors.updated_at`: an author edit takes `If-Match` (412 on a stale tag), as every
--     other CMS edit does [ADM §1.4]. The table has no version; its tag is this time, stamped by
--     the shared `set_updated_at()` trigger on each change (Q5).
--   * `cms.press.link_check_max_age_days`: rule 16. A coverage item publishes only with a working
--     https link; the admin API checks the link on demand and stores `link_status` and
--     `link_checked_at`, and a publish refuses a check older than this many days (Q1). Server-only,
--     admin-editable within 1 to 30 days.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse the new row (as for 0007).
--   * Safe to run a second time (IF NOT EXISTS; DO NOTHING on conflict; the trigger is replaced).
--   * Down: DROP TRIGGER trg_journal_authors_upd ON journal_authors; ALTER TABLE journal_authors
--     DROP COLUMN updated_at; DELETE FROM remote_config WHERE key =
--     'cms.press.link_check_max_age_days'.

ALTER TABLE journal_authors ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

DROP TRIGGER IF EXISTS trg_journal_authors_upd ON journal_authors;
CREATE TRIGGER trg_journal_authors_upd BEFORE UPDATE ON journal_authors
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

COMMENT ON COLUMN journal_authors.updated_at IS
  'P-0854 (0249): stamped on each change by set_updated_at(); the admin API''s If-Match tag.';

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('cms.press.link_check_max_age_days', '7', 'int',
   'Oldest link check, in days, a press coverage item may publish on (MOD-15 rule 16); an older check is refused until the link is checked again',
   false, 'TRX-628; P-0854; MOD-15 plan §4.3 rule 16', 1, 30, 'days', 'cms')
ON CONFLICT (key) DO NOTHING;
