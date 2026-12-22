-- 0243 · MOD-17-API-03a, the network reads (P-0844; TRX-618), as ruled by api-coordinator on
-- 22 Dec 2026. Phase: expand; a seed and an index.
--
-- 1. remote_config `network.max_range_days`: the widest range `GET /admin/v1/network/rollups`,
--    `/samples` and `/top` accept before answering 422 (plan §4.1, "422 range too wide"; the
--    Aggregates presets reach 30 days, §3.2). Default 31, bounds 1 to 90.
-- 2. A GiST index on `risk_ips.ip` (inet_ops): `/top` joins each IP prefix to the reputation rows
--    inside it (`ip <<= ip_prefix`), which the primary-key btree cannot serve. The table has no
--    writer yet and is empty, so the plain build is cheap.
--
-- Run notes
--   * Both statements are idempotent (DO NOTHING on conflict; IF NOT EXISTS); safe to run again.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('network.max_range_days', '31', 'int',
   'Widest range, in days, the network rollups, samples and top lists accept; a wider range is refused (422)',
   false, 'TRX-618; P-0844; MOD-17 plan §4.1', 1, 90, 'days', 'network')
ON CONFLICT (key) DO NOTHING;

CREATE INDEX IF NOT EXISTS idx_risk_ips_ip_gist ON risk_ips USING gist (ip inet_ops);
