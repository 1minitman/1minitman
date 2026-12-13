-- 0092 · MOD-08-API-followup-chat-action-limits (P-0472; TRX-267): limits on the chat writes that
-- had none, and a per-socket frame cap on the member WebSocket, as ruled by api-coordinator on
-- 12 Dec 2026 (found in review of #457). Phase: expand; data only.
--
-- 1. `chat.actions` (rate_limit_policies): read marking, the conversation settings patch, intro
--    open and message delete, on REST (429 with Retry-After) and on the socket (`read.mark`,
--    `intro.open`: an error frame). Each is a definer call or a member write; a client could loop
--    them at database cost. 120 a minute per member, no lockout: far above any real use (a read
--    mark per message seen, an open per intro).
-- 2. `realtime.socket_frames_per_minute` (remote_config, group realtime): the gateway's cap on the
--    frames one socket sends in a minute, whatever their event, as defence in depth behind the
--    per-event policies. Over it the socket gets an error frame (`rate_limited`), and a second
--    frame over it in the same minute closes the socket (close code 4008 `rate_limited`). 300 a
--    minute leaves room for heartbeats (2), typing (at most 120 under `chat.typing`), sends (30
--    under `messages.user`) and reads.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0007 and 0062.
--   * Safe to run a second time: ON CONFLICT DO NOTHING keeps a value already edited.

INSERT INTO rate_limit_policies (key, scope, max_requests, window_seconds, lockout_seconds, applies_to, description) VALUES
  ('chat.actions', 'account', 120, 60, NULL,
   'POST /v1/conversations/*/read, PATCH /v1/conversations/*, POST /v1/intros/*/open, DELETE /v1/messages/*, WS read.mark, intro.open',
   'Chat actions: 120 a minute per member')
ON CONFLICT (key) DO NOTHING;

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, group_key) VALUES
  ('realtime.socket_frames_per_minute', '300', 'int',
   'Most frames one member WebSocket may send in a minute; over it an error frame, then a close', false,
   'TRX-267', 'realtime')
ON CONFLICT (key) DO NOTHING;
UPDATE remote_config SET unit = 'frames', min_value = 30, max_value = 3000
 WHERE key = 'realtime.socket_frames_per_minute' AND unit IS NULL;
