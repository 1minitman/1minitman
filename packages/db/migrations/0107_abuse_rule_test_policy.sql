-- 0107 · MOD-09-API-09 (P-0498; TRX-287; GAP-MOD09-62, coordinator 14 Dec 2026).
-- The A17 test panel (`POST /admin/v1/abuse-rules/{id}/test`) runs the evaluator on a sample the
-- admin types; no existing admin policy fits, so it is limited per signed-in admin: 30 tests a
-- minute, no lockout. The route applies the policy by its key; an edit here or through A32
-- (MOD-17) applies without a restart.
--
-- Run notes
--   * Data and a view only; safe on a live database and to run a second time. Run `pnpm db:roles`
--     afterwards: the admin API reads the view.
--   * Down: DROP VIEW v_abuse_rules_admin; DELETE FROM rate_limit_policies WHERE key = 'admin.abuse_rule_test';

INSERT INTO rate_limit_policies (key, scope, max_requests, window_seconds, lockout_seconds, applies_to, description) VALUES
  ('admin.abuse_rule_test', 'account', 30, 60, NULL,
   'POST /admin/v1/abuse-rules/{id}/test',
   '30 abuse-rule test runs a minute per admin')
ON CONFLICT (key) DO NOTHING;

-- The A17 rule list sorts by `key`, by `updated_at` and by hits over 7 days; a keyset page needs a
-- column for each, so the hit count is one here (GAP-MOD09-63). Reads only; no member data.
CREATE OR REPLACE VIEW v_abuse_rules_admin AS
SELECT r.*,
       (SELECT count(*)::int FROM abuse_rule_hits h
         WHERE h.rule_id = r.id AND h.created_at > now() - interval '7 days') AS hits_7d
  FROM abuse_rules r;
COMMENT ON VIEW v_abuse_rules_admin IS 'A17 rule list (MOD-09-API-09, TRX-287): every abuse_rules column and hits_7d, the rule''s hits over the last 7 days, so the list can page on it. No text, no member.';
