-- MOD-00-DB-followup-admin-search-policy (GAP-MOD00-81, coordinator 10 Dec 2026). Admin global
-- search (`GET /admin/v1/search`, MOD-00 stage B) is limited per signed-in admin: 60 searches a
-- minute, no lockout. The route applies the policy by its key; an edit here or through A32
-- (MOD-17) applies without a restart.

INSERT INTO rate_limit_policies (key, scope, max_requests, window_seconds, lockout_seconds, applies_to, description) VALUES
  ('admin.search', 'account', 60, 60, NULL,
   'GET /admin/v1/search',
   '60 admin searches a minute per admin')
ON CONFLICT (key) DO NOTHING;
