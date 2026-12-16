-- 0176 · MOD-13-WRK-03 (P-0582; TRX-367; MOD-13 plan §8.2 row, rules 14–16; TRX-058;
-- api-coordinator 15 Dec 2026). Phase: expand.
-- What the trusted-contact sender needs on `trusted_contact_messages` to retry with backoff and
-- to never send one message twice at once (`notifications.deliver` drains this table, TRX-058):
--   attempts         sends tried so far
--   next_attempt_at  not before this time (backoff after a failed send); NULL is now
--   lease_until      a claim in progress: the row is taken until then (the send runs after the
--                    claim commits); an expired lease is taken again, and a fresh token minted
--   last_error       the vendor's error class of the last failed try (never a number or a body)
-- and a partial index for the due outbound rows. Bodies are still never stored.
--
-- Run notes
--   * Data-free; safe on a live database. Every statement is safe to run a second time.

ALTER TABLE trusted_contact_messages ADD COLUMN IF NOT EXISTS attempts smallint NOT NULL DEFAULT 0;
ALTER TABLE trusted_contact_messages ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz;
ALTER TABLE trusted_contact_messages ADD COLUMN IF NOT EXISTS lease_until timestamptz;
ALTER TABLE trusted_contact_messages ADD COLUMN IF NOT EXISTS last_error text;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_tcm_attempts') THEN
    ALTER TABLE trusted_contact_messages ADD CONSTRAINT ck_tcm_attempts CHECK (attempts >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_tcm_last_error') THEN
    ALTER TABLE trusted_contact_messages ADD CONSTRAINT ck_tcm_last_error
      CHECK (char_length(last_error) <= 60);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_tcm_due ON trusted_contact_messages (coalesce(next_attempt_at, created_at))
  WHERE direction = 'outbound' AND status = 'queued';

COMMENT ON COLUMN trusted_contact_messages.attempts IS 'Sends tried (P-0582, TRX-367).';
COMMENT ON COLUMN trusted_contact_messages.next_attempt_at IS 'Not before this time: the backoff after a failed send (P-0582).';
COMMENT ON COLUMN trusted_contact_messages.lease_until IS 'A claim in progress until then; an expired lease is taken again with a fresh share token (P-0582).';
COMMENT ON COLUMN trusted_contact_messages.last_error IS 'The error class of the last failed send; never a number or a message body (P-0582, rule 28).';
