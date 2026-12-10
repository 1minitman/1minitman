-- 0030 · MOD-02-API-followup-help-cache-limit (TRX-170; GAP-MOD00-56 (h), coordinator 10 Dec 2026):
-- how many help articles the website keeps for offline reading.
--
-- The website's service worker keeps the help articles a visitor opened, oldest out first, so
-- they still open offline. The number was a constant in the site (50); it becomes the public key
-- `site.help_cache_limit`, read by `GET /public/v1/config` as `help_cache_limit` and edited in
-- the console. The default keeps today's 50. The bounds are 1 to 500; the upper bound is a
-- PLACEHOLDER until the owner names one (GAP-MOD02-60).
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse this row (as for 0007).
--   * Safe to run a second time.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('site.help_cache_limit', '50', 'int', 'Help articles the website keeps for offline reading, oldest out first', true, 'TRX-170', 1, 500, 'articles', 'site')
ON CONFLICT (key) DO NOTHING;
