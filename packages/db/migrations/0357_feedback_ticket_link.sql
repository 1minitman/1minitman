-- 0357 · A feedback row names the support ticket opened from it (P-1323; TRX-1097; GAP-MOD14-43;
-- coordinator, 30 Dec 2026).
--
-- [ADM A27] Feedback has "Create ticket from feedback", and the MOD-14 plan §3 opens it as a new
-- ticket with `channel = 'feedback'` (the value exists in ticket_channel_t since 0001). The admin
-- route `POST /admin/v1/feedback/{id}/ticket` (P-1323) opens it; this column is what makes it one
-- ticket per feedback row (UNIQUE), lets the console show and link the ticket, and turns a second
-- open into 409 rather than a duplicate. ON DELETE SET NULL: a ticket purged after its 24 months
-- (DB-06 §5 row 19) leaves the feedback, which has its own period, unlinked.
--
-- Run notes
--   * One nullable column with a unique index; no data changes. Safe on a live database and to
--     run a second time.
--   * Down: ALTER TABLE feedback DROP COLUMN ticket_id.

ALTER TABLE feedback
  ADD COLUMN IF NOT EXISTS ticket_id uuid REFERENCES support_tickets(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_feedback_ticket ON feedback (ticket_id)
  WHERE ticket_id IS NOT NULL;

COMMENT ON COLUMN feedback.ticket_id IS
  'P-1323 (GAP-MOD14-43): the support ticket an admin opened from this feedback (channel feedback); one at most.';
