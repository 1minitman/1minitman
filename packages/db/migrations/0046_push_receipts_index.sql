-- 0046 · MOD-11-WRK-02c (P-0357; TRX-193; MOD-11 rule 12): the index for the push receipts pass
-- of notifications.deliver.
--
-- Each pass reads the oldest tickets of notification_push_tickets that still wait for a receipt
-- (receipt_status NULL, a vendor ticket id), sent at least Expo's wait ago and within the time
-- Expo keeps receipts, and expires those older than that (GAP-MOD11-75). Answered tickets leave
-- the predicate, so the index holds only the tickets still waiting: at most about a day of
-- pushes, however long the table grows.
--
-- 1. idx_push_tickets_receipt_due (created_at) WHERE receipt_status IS NULL AND ticket_id IS NOT
--    NULL: the due read, oldest first, and the expiry.
--
-- Built in the migration's transaction: the table holds no member traffic before launch. The
-- EXPLAIN plan is in 1MM-DB-04 (P-0357).
--
-- Run notes
--   * Run `pnpm db:roles` afterwards, as after every migration.
--   * Not safe to run a second time (CREATE INDEX); the runner records it once.

CREATE INDEX idx_push_tickets_receipt_due
  ON notification_push_tickets (created_at)
  WHERE receipt_status IS NULL AND ticket_id IS NOT NULL;
