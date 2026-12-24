-- 0279 · MOD-18-API-07 (P-0980; TRX-755; GAP-MOD18-04, the manual half settled by TRX-026): the
-- most rows one A34 installs import takes. Phase: expand; data only.
--
-- `POST /admin/v1/analytics/installs/import` takes a canonical CSV of store installs per day,
-- platform and country (`source = 'manual'`, until the store-report job has its keys) and writes it
-- all or none. `analytics.installs_import_max_rows` caps one file: 5000, an admin may change it
-- within 1..50000 (coordinator, 24 Dec 2026), as `billing.payouts_import_max_rows` does for A23.
-- The body itself is capped by the admin surface's 1 MiB limit.
--
-- Run notes
--   * Data only; safe on a live database and to run a second time (a value an editor set is kept).
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0257.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts.
--   * Down: delete the key.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('analytics.installs_import_max_rows', '5000', 'int',
   'A34: the most install rows one CSV import takes; a larger file is refused whole',
   false, 'TRX-755', 1, 50000, 'rows', 'analytics')
ON CONFLICT (key) DO NOTHING;
