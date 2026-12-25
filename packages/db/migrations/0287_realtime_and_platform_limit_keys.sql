-- 0287 · MOD-00 follow-up (P-1003; TRX-779; P-0999 group C, realtime and platform): the limits the
-- API coded as Recommendations become admin-managed keys. Phase: expand; data only.
--
-- Each key is seeded at the value the code uses today, so nothing changes until an admin edits it,
-- and carries bounds so the console refuses a value the code would not accept. The API reads them
-- through its live settings (a snapshot refreshed every 60 s, MOD-02 rule 3's budget).
--
--   * realtime.ws_auth_timeout_ms 10000 (1000..60000), ws_max_frame_bytes 65536 (4096..65536,
--     lower only: Bun's own cap stays 64 KiB), ws_slow_consumer_bytes 1048576 (65536..4194304),
--     ws_max_pending_frames 32 (1..256): GAP-MOD00-24.
--   * realtime.admin_stream_max_queued 100 (10..1000): GAP-MOD00-25.
--   * network.stream_max_queued 100 (10..1000), network.live_watch_check_ms 1000 (250..10000).
--   * platform.idempotency_lease_seconds 60 (10..600): GAP-MOD00-23.
--   * admin.pending_signin_seconds 300 (60..300, lower only: a longer sign-in window is a security
--     change nothing rules; coordinator, 25 Dec 2026): GAP-MOD01-15 (g).
--   * platform.body_limit_bytes.<surface>, lower only, its ceiling today's limit: GAP-MOD00-37 (d).
--     The floors keep a typo from breaking real traffic (a 2,000-character message, a provider
--     webhook; coordinator, 25 Dec 2026): member and admin 65536..1048576, public and other
--     16384..65536, webhooks 262144..1048576.
--
-- Run notes
--   * Data only; safe on a live database and to run a second time (a value an editor set is kept).
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0257.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts.
--   * Down: delete the keys.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('realtime.ws_auth_timeout_ms', '10000', 'int',
   'Milliseconds a new member socket has to send its auth frame before it is closed',
   false, 'TRX-779', 1000, 60000, 'ms', 'realtime'),
  ('realtime.ws_max_frame_bytes', '65536', 'int',
   'Largest frame a member socket may send; a larger one closes it (can only lower the 64 KiB cap)',
   false, 'TRX-779', 4096, 65536, 'bytes', 'realtime'),
  ('realtime.ws_slow_consumer_bytes', '1048576', 'int',
   'Bytes waiting to be sent to one socket before it is closed as a slow consumer',
   false, 'TRX-779', 65536, 4194304, 'bytes', 'realtime'),
  ('realtime.ws_max_pending_frames', '32', 'int',
   'Frames one socket may have waiting to be handled before it is closed',
   false, 'TRX-779', 1, 256, 'frames', 'realtime'),
  ('realtime.admin_stream_max_queued', '100', 'int',
   'Events waiting for one slow console tab before its live stream closes',
   false, 'TRX-779', 10, 1000, 'events', 'realtime'),
  ('network.stream_max_queued', '100', 'int',
   'Samples waiting for one slow console tab before its network stream drops them',
   false, 'TRX-779', 10, 1000, 'samples', 'network'),
  ('network.live_watch_check_ms', '1000', 'int',
   'How often the API asks whether any console tab is watching the network stream',
   false, 'TRX-779', 250, 10000, 'ms', 'network'),
  ('platform.idempotency_lease_seconds', '60', 'int',
   'How long a running request holds its Idempotency-Key; a crashed instance frees it after this',
   false, 'TRX-779', 10, 600, 'seconds', 'platform'),
  ('admin.pending_signin_seconds', '300', 'int',
   'How long an admin sign-in past the password waits for its second factor (can only shorten)',
   false, 'TRX-779', 60, 300, 'seconds', 'admin'),
  ('platform.body_limit_bytes.member', '1048576', 'int',
   'Largest request body on the member API (can only lower today''s limit)',
   false, 'TRX-779', 65536, 1048576, 'bytes', 'platform'),
  ('platform.body_limit_bytes.admin', '1048576', 'int',
   'Largest request body on the admin API (can only lower today''s limit)',
   false, 'TRX-779', 65536, 1048576, 'bytes', 'platform'),
  ('platform.body_limit_bytes.public', '65536', 'int',
   'Largest request body on the website API (can only lower today''s limit)',
   false, 'TRX-779', 16384, 65536, 'bytes', 'platform'),
  ('platform.body_limit_bytes.webhooks', '1048576', 'int',
   'Largest vendor webhook body (can only lower today''s limit)',
   false, 'TRX-779', 262144, 1048576, 'bytes', 'platform'),
  ('platform.body_limit_bytes.other', '65536', 'int',
   'Largest body on any other path (health, docs, the socket upgrade; can only lower today''s limit)',
   false, 'TRX-779', 16384, 65536, 'bytes', 'platform')
ON CONFLICT (key) DO NOTHING;
