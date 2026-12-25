-- 0293 · MOD-00 follow-up (P-1005; TRX-781): every vendor call timeout becomes an admin-managed
-- key. Phase: expand; data only. (0284 was retired; this change set is P-1005.)
--
-- Each outbound vendor call read its timeout from a constant in the code. Each now reads a
-- remote_config key where the call is made (packages/db vendor-timeouts.ts), and falls back to
-- the coded value when the key is unset or out of its bounds. The keys are seeded here at the
-- values the code uses today, so nothing changes until an admin edits them:
--   * vendors.oauth_jwks.timeout_ms    2000 (500..30000)    the Apple / Google JWKS fetch (API)
--   * vendors.pwned.timeout_ms         3000 (500..30000)    the breached-password range check (API)
--   * vendors.r2.digest_timeout_ms    60000 (5000..300000)  hashing a stored object (API)
--   * vendors.aws.timeout_ms           5000 (500..30000)    one KMS call (API field keys, backups)
--   * vendors.default.timeout_ms      10000 (500..30000)    SMS, push and email sends (worker)
--   * vendors.revenuecat.timeout_ms    5000 (500..30000)    one RevenueCat call (worker)
--   * vendors.flutterwave.timeout_ms  10000 (500..30000)    one Flutterwave call (API, worker)
--   * vendors.twilio.timeout_ms       10000 (500..30000)    the trusted-contact SMS (worker)
-- `vendors.r2.timeout_ms` (0281) moves from group `platform` to `vendors`: vendor keys live in
-- group `vendors` (P-0999 ruling on GAP-STD16-02).
--
-- Run notes
--   * Data only; safe on a live database and to run a second time (a value an editor set is kept).
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0257.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts.
--   * Down: delete the eight keys; set vendors.r2.timeout_ms's group_key back to 'platform'.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('vendors.oauth_jwks.timeout_ms', '2000', 'int',
   'Milliseconds the fetch of a sign-in provider''s public keys (Apple, Google JWKS) may take before sign-in fails',
   false, 'TRX-781', 500, 30000, 'ms', 'vendors'),
  ('vendors.pwned.timeout_ms', '3000', 'int',
   'Milliseconds the breached-password range check may take before it fails (the password is refused with 503, never accepted unchecked)',
   false, 'TRX-781', 500, 30000, 'ms', 'vendors'),
  ('vendors.r2.digest_timeout_ms', '60000', 'int',
   'Milliseconds reading and hashing one stored object (a digest of an upload) may take before it fails',
   false, 'TRX-781', 5000, 300000, 'ms', 'vendors'),
  ('vendors.aws.timeout_ms', '5000', 'int',
   'Milliseconds one AWS KMS call (field keys, backup data keys) may take before it fails',
   false, 'TRX-781', 500, 30000, 'ms', 'vendors'),
  ('vendors.default.timeout_ms', '10000', 'int',
   'Milliseconds one notification send (SMS, push, email) may take before it fails and is retried',
   false, 'TRX-781', 500, 30000, 'ms', 'vendors'),
  ('vendors.revenuecat.timeout_ms', '5000', 'int',
   'Milliseconds one RevenueCat call may take before it fails',
   false, 'TRX-781', 500, 30000, 'ms', 'vendors'),
  ('vendors.flutterwave.timeout_ms', '10000', 'int',
   'Milliseconds one Flutterwave call may take before it fails',
   false, 'TRX-781', 500, 30000, 'ms', 'vendors'),
  ('vendors.twilio.timeout_ms', '10000', 'int',
   'Milliseconds one trusted-contact SMS through Twilio may take before it fails and is retried',
   false, 'TRX-781', 500, 30000, 'ms', 'vendors')
ON CONFLICT (key) DO NOTHING;

UPDATE remote_config SET group_key = 'vendors' WHERE key = 'vendors.r2.timeout_ms' AND group_key = 'platform';
