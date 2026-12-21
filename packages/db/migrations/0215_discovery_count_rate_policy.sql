-- 0215 · MOD-07-API-followup-draft-count (P-0731; TRX-509; GAP-MOD07-44): the rate policy of the
-- discovery pool count, as ruled by api-coordinator on 20 Dec 2026. Phase: expand; data only.
--
-- `GET /v1/discovery/count` (the saved preferences, P3's meter) and `POST /v1/discovery/count`
-- (a draft filter set, D1·F's "Show N specs", sent debounced while the member edits) both count
-- under `discovery.count`: 30 a minute per member, no lockout. A debounced meter sends at most
-- about two a second for a few seconds; each count is one capped COUNT of the candidate query.
-- The console edits the value like every policy, without a restart.
--
-- Run notes
--   * Safe to run a second time: ON CONFLICT DO NOTHING keeps a value already edited.
--   * Down: DELETE FROM rate_limit_policies WHERE key = 'discovery.count'.

INSERT INTO rate_limit_policies (key, scope, max_requests, window_seconds, lockout_seconds, applies_to, description) VALUES
  ('discovery.count', 'account', 30, 60, NULL,
   'GET /v1/discovery/count, POST /v1/discovery/count',
   'Discovery pool count (saved preferences and a draft filter set): 30 a minute per member, for a debounced meter')
ON CONFLICT (key) DO NOTHING;
