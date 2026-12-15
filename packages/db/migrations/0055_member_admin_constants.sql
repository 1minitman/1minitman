-- 0055 · Member-administration constants (MOD-05-DB-01, P-0392; GAP-MOD05-05, settled by TRX-052).
-- Phase: expand; four remote_config rows, nothing else.
--
-- The spec fixes these as constants with no config key ([ADM A09], [ADM A10], [ADM A11],
-- [INV AS1]); rule 3 (everything is admin-managed) makes them keys:
--
-- 1. `admin.bulk_action_max` = 50 (A09): the most members one bulk action (revoke sessions,
--    add to a saved list, export selected) may take. Bounded 1–50: the spec's 50 is a ceiling,
--    so the key can be tightened but not loosened past it, like the other admin rules (0009).
--    Not public: only the admin API reads it.
-- 2. `admin.pii_reveal_seconds` = 300 (A10): how long a revealed PII field stays shown in Member
--    360 before it is masked again ("5 minutes"). Bounded 60–1800 seconds (1 to 30 minutes): a
--    reveal shorter than a minute cannot be read, and one longer than the 30-minute admin idle
--    timeout outlives the session. The bounds are this migration's choice, not the spec's.
-- 3. `safety.sanction_durations` (A11): the duration options of the sanction dialog, restrict in
--    hours (24 h, 7 days, 30 days) and suspend in days (7, 30). "None", "custom" (restrict) and
--    "Permanent" (suspend) stay in the dialog: they are not durations. Not public.
-- 4. `appeals.restricted_text_max` = 600 (AS1): the most characters of "Tell us your side" on the
--    restricted screen, below the column's 1500 (appeals.text CHECK). Public: the app reads it
--    from GET /v1/config.
--
-- "Blur photos" stays a per-browser preference of the console and has no key (GAP-MOD05-05).
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse these rows (as for 0007).
--   * Safe to run a second time: a value already set is kept (ON CONFLICT DO NOTHING).
--   * Down: delete the four keys.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('admin.bulk_action_max', '50', 'int', 'Most members one bulk action in the member directory may take (revoke sessions, add to a saved list, export selected)', false, 'A09', 1, 50, 'members', 'admin'),
  ('admin.pii_reveal_seconds', '300', 'int', 'How long a revealed personal field stays shown in Member 360 before it is masked again', false, 'A10', 60, 1800, 'seconds', 'admin'),
  ('safety.sanction_durations', '{"restrict_hours":[24,168,720],"suspend_days":[7,30]}', 'json', 'Duration options of the sanction dialog: restrict in hours, suspend in days (none, custom and permanent are always offered)', false, 'A11', NULL, NULL, NULL, 'safety'),
  ('appeals.restricted_text_max', '600', 'int', 'Most characters of "Tell us your side" on the restricted screen (AS1), below the 1500 an appeal may hold', true, 'AS1', 1, 1500, 'characters', 'appeals')
ON CONFLICT (key) DO NOTHING;
