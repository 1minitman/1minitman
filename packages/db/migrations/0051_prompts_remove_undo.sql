-- 0051 · MOD-04-API-03 (P-0386; TRX-203; GAP-MOD04-05, coordinator 12 Dec 2026): the undo window
-- after a member removes a prompt answer (PM8 "Remove … Undo").
--
-- `prompts.remove_undo_seconds` is read by `DELETE /v1/me/prompts/{position}`, which sets the
-- answer's `undo_until` to now plus this many seconds; `POST /v1/me/prompts/{position}/restore`
-- answers 410 `window_closed` after it. 10 seconds is GAP-MOD04-05's proposed value, logged for the
-- owner to confirm (admins may change it in A20 within 5 to 60). Public: the app shows the Undo bar
-- for as long.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse this row (as for 0007).
--   * Safe to run a second time.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('prompts.remove_undo_seconds', '10', 'int', 'Seconds a removed prompt answer can be restored with Undo (PM8)', true, 'PM8, TRX-203', 5, 60, 'seconds', 'prompts')
ON CONFLICT (key) DO NOTHING;
