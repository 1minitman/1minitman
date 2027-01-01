-- 0375 · Two values the member app hard-coded, as public remote-config keys (P-1408; TRX-1183;
-- GAP-MOD04-05, the P3 threshold; GAP-MOD08-60; settled by TRX-052; coordinator, 1 Jan 2027).
--
--   preferences.pool_low_threshold  10: P3's match-pool meter suggests relaxing a filter below this
--                                   many matches ([UF §9.1]; GAP-MOD04-05's proposed insert, at the
--                                   plan's 10). Admins may set 1 to 100.
--   realtime.poll_seconds           15: how often the app's screens poll while its socket is down
--                                   (ADR-0019's fallback; the app's constant until now). Admins may
--                                   set 5 to 120.
--
-- Both are public: the app reads them from the config bootstrap, and keeps its own 10 and 15 when
-- a key is missing or outside those bounds. `offline.cached_specs_max` (GAP-MOD00-05's mobile half)
-- is not seeded: the app keeps no offline card cache (ruling N3, P-1127: the query cache is
-- memory-only), so nothing would read it (coordinator, 1 Jan 2027).
--
-- Run notes
--   * Two rows; an existing row is left as it is (ON CONFLICT DO NOTHING). Safe on a live database
--     and to run a second time.
--   * Down: DELETE FROM remote_config WHERE key IN ('preferences.pool_low_threshold',
--     'realtime.poll_seconds').

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('preferences.pool_low_threshold', '10', 'int',
   'Below this many matches, the partner preferences meter suggests relaxing a filter (P3)',
   true, 'P3; TRX-052; GAP-MOD04-05; P-1408', 1, 100, 'matches', 'discovery'),
  ('realtime.poll_seconds', '15', 'int',
   'Seconds between the app''s refreshes while its live connection is down',
   true, 'ADR-0019; TRX-052; GAP-MOD08-60; P-1408', 5, 120, 'seconds', 'realtime')
ON CONFLICT (key) DO NOTHING;
