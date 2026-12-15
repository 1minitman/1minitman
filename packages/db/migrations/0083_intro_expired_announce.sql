-- 0083 · MOD-08-WRK-followup-intro-expired-announce (P-0467; TRX-256; GAP-MOD08-26; coordinator
-- 12 Dec 2026): every expired intro is announced to both members, whichever path expired it.
--
-- `intro.expire` (0072) sends `intro.decided` (outcome `expired`) only for the sessions it expires
-- itself. Since 0081 (P-0465) `unmatch()` and the block trigger expire intro sessions too, and
-- nobody told the members. The session now records when its expiry was announced:
--   * `intro_sessions.decided_announced_at` (nullable): set by `intro.expire` in the same write
--     that expires a session; a sweep in the same job announces every other expired session
--     (`status = 'expired' AND decided_announced_at IS NULL`, FOR UPDATE SKIP LOCKED) and sets it.
--   * Both members get the same frame as a timeout, block or not (coordinator).
--   * Backfill: sessions expired before this file are marked announced at their last update, so
--     the first sweep does not send stale frames.
--   * A partial index keeps the sweep's scan to the unannounced rows.
-- No grant changes: the worker already updates intro_sessions; the member and admin APIs do not
-- write it (0071), and the admin API's reads are table-wide.
--
-- Run notes
--   * Adding a nullable column with no default is a catalogue-only change. The backfill touches
--     only expired rows (MOD-08 is not live, so few or none).
--   * Safe to run a second time.

ALTER TABLE intro_sessions ADD COLUMN IF NOT EXISTS decided_announced_at timestamptz;
COMMENT ON COLUMN intro_sessions.decided_announced_at IS 'Expiry announcements only: when both members were sent intro.decided (outcome expired) for an expired session (migration 0083, TRX-256); null until announced. A decided or skipped session is announced by the decision path and keeps this null.';

UPDATE intro_sessions SET decided_announced_at = updated_at
 WHERE status = 'expired' AND decided_announced_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_intro_sessions_expired_unannounced ON intro_sessions (id)
  WHERE status = 'expired' AND decided_announced_at IS NULL;
