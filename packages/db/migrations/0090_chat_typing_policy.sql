-- 0090 · MOD-08-API-10 (P-0454; TRX-265): the rate-limit policy of the chat typing frames, as
-- ruled by api-coordinator on 12 Dec 2026. Phase: expand; data only.
--
-- `typing.start` and `typing.stop` on the member WebSocket (plan §4.2) each write a 6-second Redis
-- key; a client could otherwise send them without limit. The handlers check this policy per member
-- and drop a frame over it without an error frame (typing is a hint, never a failure the member
-- sees). 20 frames in 10 seconds is a burst cap well above normal typing (a refresh every few
-- seconds, and one stop). No lockout. An edit here or through A32 applies without a restart.
--
-- Run notes
--   * Safe to run a second time: ON CONFLICT DO NOTHING keeps a value already edited.

INSERT INTO rate_limit_policies (key, scope, max_requests, window_seconds, lockout_seconds, applies_to, description) VALUES
  ('chat.typing', 'account', 20, 10, NULL,
   'WS typing.start, typing.stop',
   'Typing frames: a burst cap of 20 in 10 seconds per member; over it the frame is dropped silently')
ON CONFLICT (key) DO NOTHING;
