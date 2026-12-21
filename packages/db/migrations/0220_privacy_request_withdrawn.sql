-- 0220 · MOD-16-API-05b follow-up, withdrawing a privacy request (P-0758; TRX-535;
-- GAP-MOD16-45; coordinator, 21 Dec 2026). Phase: expand.
--
-- A requester may withdraw a privacy request while it is open or in progress; the DPO records it
-- in A36 with the requester's reason. The status CHECK of 0001 allowed only open, in_progress,
-- completed and rejected, so the request gains a fifth, closing status: `withdrawn`. It counts as
-- closed everywhere a closed request does (no SLA, no export, `completed_at` set), and the due
-- index (`status IN ('open','in_progress')`) and the member policies of 0184 / 0212 are unchanged.
--
-- Run notes
--   * No data changes: every existing row has one of the four old statuses, which stay allowed.
--   * The CHECK is replaced in this file's transaction under a brief lock; the table is small.
--   * Safe to run a second time (the old constraint is dropped if present, the new one replaced).

ALTER TABLE privacy_requests DROP CONSTRAINT IF EXISTS privacy_requests_status_check;
ALTER TABLE privacy_requests DROP CONSTRAINT IF EXISTS ck_privacy_requests_status;
ALTER TABLE privacy_requests ADD CONSTRAINT ck_privacy_requests_status
  CHECK (status IN ('open', 'in_progress', 'completed', 'rejected', 'withdrawn'));
COMMENT ON CONSTRAINT ck_privacy_requests_status ON privacy_requests IS
  'Request lifecycle: open and in_progress are live; completed, rejected and withdrawn are closed (0220, GAP-MOD16-45).';
