-- 0117 · MOD-10-API-01 (P-0506; TRX-297; coordinator, 14 Dec 2026): how long the plans read may
-- be cached.
--
-- `plans.cache_max_age_seconds` is read at each request of `GET /v1/plans` and
-- `GET /public/v1/plans` and sent as `Cache-Control: public, max-age=<value>`; the `ETag` lets a
-- cache revalidate for a 304 after that. 300 is the coordinator's engineering decision (TRX-297):
-- a price or plan change reaches every reader within five minutes. Admins may change it in A31
-- within 0 to 86400; 0 means every read revalidates. Not public: the header carries it.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse this row (as for 0007).
--   * Safe to run a second time.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('plans.cache_max_age_seconds', '300', 'int', 'Seconds the edge and browsers may keep GET /v1/plans and GET /public/v1/plans before revalidating with the ETag', false, 'TRX-297', 0, 86400, 'seconds', 'billing')
ON CONFLICT (key) DO NOTHING;
