-- 0045 · MOD-11-WRK-02b (P-0356; TRX-192; MOD-11 rule 10): indexes for the throttle decisions of
-- notifications.deliver.
--
-- Throttles are decided from the outbox inside the claim transaction (TRX-192 (7)), not from a
-- Redis key. Each decision reads the siblings of the claimed row: the rows of the same recipient,
-- template and channel, sent (sent_at), marked and in flight (provider set, status queued) or
-- still waiting (queued, batched, throttled). No index served that: idx_notifications_due has no
-- recipient, and the dedupe indexes key on dedupe_key.
--
-- 1. idx_notifications_throttle (user_id, template_code, channel, sent_at DESC): a member's
--    siblings; batch reads the newest send within its window, daily the sends of the local day,
--    once any earlier send, and newest-wins (batch, collapse) the waiting rows after this one.
--    sent_at is in the key, not the predicate, so in-flight and waiting rows (sent_at NULL) are
--    found too.
-- 2. idx_notifications_throttle_address (recipient_hash, template_code, channel): non-member rows
--    (staff, waitlist, newsletter) only meet `once`, keyed by the sealed address's hash.
--
-- Built in the migration's transaction: the table holds no member traffic before launch. The
-- EXPLAIN plans are in 1MM-DB-04 (P-0356).
--
-- Run notes
--   * Run `pnpm db:roles` afterwards, as after every migration.
--   * Not safe to run a second time (CREATE INDEX); the runner records it once.

CREATE INDEX idx_notifications_throttle
  ON notifications (user_id, template_code, channel, sent_at DESC)
  WHERE user_id IS NOT NULL AND template_code IS NOT NULL;

CREATE INDEX idx_notifications_throttle_address
  ON notifications (recipient_hash, template_code, channel)
  WHERE user_id IS NULL AND recipient_hash IS NOT NULL AND template_code IS NOT NULL;
