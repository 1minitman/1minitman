-- 0044 · MOD-11-WRK-02a (P-0355; TRX-191; GAP-MOD11-73, coordinator 11 Dec 2026). Phase: expand.
--
-- 1. notification_push_tickets: the vendor's ticket for each device one push row went to. A push
--    row of `notifications` goes to every active token of the member, and the vendor answers one
--    ticket per token, while `notifications.provider_msg_id` holds one id. The receipts job
--    (MOD-11-WRK-02c) reads the tickets back by `ticket_id`, and a receipt that says the device is
--    gone invalidates that token (rule 12). The table holds no message content and no token
--    value: the token is the `push_token_id` reference only. Rows go with their notification
--    (cascade), so `retention.purge` of `notifications` at 90 days removes them too, and with
--    their token when the member forgets the device. PII: none beyond the reference.
-- 2. The discreet push text (rule 9, [CN notif-rules]): with discreet mode on, a push's title and
--    body are replaced by these two strings, in the member's locale, else en. Provisional copy
--    until the owner's copy review (GAP-MOD11-73); the same text is in packages/i18n en.json
--    (`DISCREET_COPY`). ON CONFLICT DO NOTHING keeps any value an editor has set.
--
-- Run notes
--   * Run `pnpm db:roles` afterwards: the grants follow the schema.
--   * Not safe to run a second time (CREATE TABLE); the runner records it once.

CREATE TABLE notification_push_tickets (
  id              uuid PRIMARY KEY DEFAULT uuid_v7(),
  notification_id uuid NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  push_token_id   uuid NOT NULL REFERENCES push_tokens(id) ON DELETE CASCADE,
  -- The vendor's ticket id; null when the vendor refused this device at send time.
  ticket_id       text CHECK (ticket_id IS NULL OR char_length(ticket_id) BETWEEN 1 AND 200),
  -- `ok` or the refusal (`device_not_registered`, `message_too_big`, …) at send time.
  ticket_status   text NOT NULL CHECK (ticket_status ~ '^[a-z_]{1,40}$'),
  -- Filled by the receipts job (MOD-11-WRK-02c).
  receipt_status  text CHECK (receipt_status IS NULL OR receipt_status ~ '^[a-z_]{1,40}$'),
  checked_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (notification_id, push_token_id)
);
-- The cascade from a forgotten token looks rows up by token.
CREATE INDEX idx_push_tickets_token ON notification_push_tickets (push_token_id);
COMMENT ON TABLE notification_push_tickets IS 'MOD-11 TRX-191: the vendor ticket of each device a push notification went to; read by the receipts job (WRK-02c, rule 12). No message content, no token value. Goes with its notification (90 days) or its token. PII: none.';

INSERT INTO i18n_strings (key, locale, value, status, is_icu, description) VALUES
  ('notif.discreet.title', 'en', '1minitman', 'published', false, 'Push title in discreet mode (rule 9, CN notif-rules): replaces every title. Provisional (GAP-MOD11-73).'),
  ('notif.discreet.body', 'en', 'You have a new notification', 'published', false, 'Push body in discreet mode (rule 9, CN notif-rules): replaces every body. Provisional (GAP-MOD11-73).')
ON CONFLICT (key, locale) DO NOTHING;
