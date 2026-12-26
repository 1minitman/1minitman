-- 0297 · MOD-00 follow-up (P-1006; TRX-782; GAP-STD16-02; P-0999 survey): the Redis command and
-- publish timeouts the code used as Recommendations become admin-managed keys. Phase: expand; data
-- only. (0288 was retired; this is 0297.)
--
-- Coordinator rulings: two Redis keys, in the group `vendors`; one command key at 100 ms, while the
-- three slower sites keep their own coded values as floors (seen events 250 ms, the deck 300 ms,
-- pending phones 500 ms), so an admin can lower the key but never those sites below them. Each key
-- is seeded at the value the code uses today, so nothing changes until an admin edits it. The API
-- reads both through its live settings (refreshed every 60 s); the worker reads the publish key
-- when each job run starts.
--
--   * vendors.redis.command_timeout_ms 100 (20..5000): every request-path Redis command in the API
--     (rate limiter, session deny list, idempotency, realtime, caches, sign-in state).
--   * vendors.redis.publish_timeout_ms 1000 (100..10000): the worker's Redis publishes (inbox,
--     account, member and admin events, the entitlement signal), all coded at 1000 ms.
--
-- Run notes
--   * Data only; safe on a live database and to run a second time (a value an editor set is kept).
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0257.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts.
--   * Down: delete the two keys.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('vendors.redis.command_timeout_ms', '100', 'int',
   'Milliseconds one request-path Redis command may take before it fails (the seen-events, deck and pending-phone stores never go below their own 250, 300 and 500)',
   false, 'TRX-782', 20, 5000, 'ms', 'vendors'),
  ('vendors.redis.publish_timeout_ms', '1000', 'int',
   'Milliseconds one Redis publish (a signal to members'' or admins'' open clients) may take before it fails',
   false, 'TRX-782', 100, 10000, 'ms', 'vendors')
ON CONFLICT (key) DO NOTHING;
