-- 0359 · Two console values the spec names, as admin-managed keys (P-1348; TRX-1123;
-- GAP-MOD00-05, admin half; GAP-MOD18-05, last key; settled by TRX-052; coordinator, 30 Dec 2026).
--
--   admin.display_timezone        "Africa/Lagos": the time zone of dates in the admin console
--                                 ([ADM A01]: WAT). GAP-MOD00-05's proposed insert, as written.
--                                 `GET /admin/v1/me` carries it in `settings`, and the console's
--                                 date ranges read it (A06, A07); every date formatter follows in
--                                 P-1349.
--   analytics.overview_ranges_days [1, 7, 30, 90]: the date ranges A33's overview offers (Today,
--                                 7, 30 and 90 days; [ADM A33]). The last GAP-MOD18-05 key still a
--                                 literal after 0283 (P-1001). `GET /admin/v1/analytics/overview`
--                                 answers it as `range_options_days`.
--
-- Both are non-public. The mobile half of GAP-MOD00-05 (`offline.cached_specs_max`) is not seeded
-- here: it stays open for the mobile lane.
--
-- Run notes
--   * Two rows; an existing row is left as it is (ON CONFLICT DO NOTHING). Safe on a live database
--     and to run a second time.
--   * Down: DELETE FROM remote_config WHERE key IN ('admin.display_timezone',
--     'analytics.overview_ranges_days').

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, group_key) VALUES
  ('admin.display_timezone', '"Africa/Lagos"', 'string',
   'Time zone for dates in the admin console (an IANA name, e.g. Africa/Lagos)',
   false, 'ADMIN A01; TRX-052; GAP-MOD00-05; P-1348', 'admin'),
  ('analytics.overview_ranges_days', '[1, 7, 30, 90]', 'json',
   'Date ranges (days) the analytics overview offers; 1 is Today. Each within the 90-day bound',
   false, 'ADMIN A33; TRX-052; GAP-MOD18-05; P-1348', 'analytics')
ON CONFLICT (key) DO NOTHING;
