-- 0053 · MOD-04-API-05 (P-0390; TRX-206; GAP-MOD04-05, coordinator 12 Dec 2026): the most items one
-- A13 bulk decision may take (rule 20, [ADM A13] "bulk approve / reject (max 50)").
--
-- `media.bulk_decide_max` is read by `POST /admin/v1/media/bulk-decide`, which refuses a larger
-- list with 422 `validation`. 50 is the spec's figure; admins may lower it in A20 (1 to 50). Not
-- public: only the console reads it, through the admin config.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse this row (as for 0007).
--   * Safe to run a second time.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('media.bulk_decide_max', '50', 'int', 'Most media one A13 bulk approve or reject may take', false, 'ADMIN A13, TRX-206', 1, 50, 'items', 'presence')
ON CONFLICT (key) DO NOTHING;
