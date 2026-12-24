-- 0277 · MOD-18-DB-03 (P-0978; TRX-753, TRX-090; GAP-MOD18-02, decided 26 Nov 2026): the client
-- analytics settings the website already has and the member app and billing web app lacked.
--
-- `analytics.client` holds what a client needs to send its consented events to PostHog: the vendor,
-- the project's public key and host, and whether session replay is on. It is public (clients read
-- it through the public config), and holds the public key only, never a secret. Seeded as decided:
-- the project key and host not set (null) until the owner fills them in the console (the projects
-- are the owner's, MOD-18-OPS-01), and session replay off.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse this row (as for 0007).
--   * Safe to run a second time: a value an editor set is kept.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, group_key) VALUES
  ('analytics.client', '{"vendor":"posthog","project_key":null,"host":null,"session_replay":false}', 'json', 'Client analytics settings (public key only)', true, 'GAP-MOD18-02', 'analytics')
ON CONFLICT (key) DO NOTHING;
