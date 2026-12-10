-- 0032 · MOD-18-API-02-followup-batch-max (P-0276; TRX-173; GAP-MOD18-18, coordinator 10 Dec 2026):
-- the most events one `POST /v1/events` batch may hold.
--
-- `analytics.batch_max_events` is read by `POST /v1/events` (MOD-18-API-02) before anything else.
-- It is seeded with no value (JSON null, "not set"): the number is the owner's (TRX-101), and
-- nothing is guessed. While it is not set, every batch answers 503 `dependency_unavailable`; once
-- the owner sets it in the console, a batch over it answers 422. A whole number of at least 1;
-- no upper bound is given (GAP-MOD18-18, PLACEHOLDER). Not public: only the API reads it.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse this row (as for 0007).
--   * Safe to run a second time.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('analytics.batch_max_events', 'null', 'int', 'Most events one POST /v1/events batch may hold. Not set: every batch is refused (503) until the owner sets it', false, 'TRX-173', 1, NULL, 'events', 'analytics')
ON CONFLICT (key) DO NOTHING;
