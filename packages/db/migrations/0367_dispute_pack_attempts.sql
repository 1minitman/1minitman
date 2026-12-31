-- 0367 · MOD-10 (P-1356; TRX-1131): the dispute evidence pack's render attempts, so one dispute that
-- keeps failing never holds up the rest. Phase: expand; two columns, no data.
--
-- `invoices.render`'s second pass (P-1330, TRX-1104) renders each declined dispute without a PDF,
-- the oldest decision first, 50 a run. A dispute whose render or upload fails stays due and is
-- read again first, so 50 that always fail would block every later one, and nothing says so. Now
-- (coordinator, 31 Dec 2026):
--
--   evidence_pdf_attempted_at: when the pass last tried this dispute. The pass takes the disputes
--     never tried first, then the longest untried, so each run moves on past the failing ones.
--   evidence_pdf_failures: failed renders in a row, reset to 0 when the PDF is stored. At five
--     (a code constant, not a setting: coordinator, 31 Dec 2026) the dispute raises one job.failed.
--
-- Run notes
--   * Expand only: a nullable column and a column with a constant default (no table rewrite on
--     PostgreSQL 11+); safe on a live database and to run a second time.
--   * The worker reads and writes both through its existing grant on disputes; no API role
--     touches them (disputes is off app_api since 0267).
--   * After this file, regenerate the migrations manifest.
--   * Down: drop the two columns.

ALTER TABLE disputes
  ADD COLUMN IF NOT EXISTS evidence_pdf_attempted_at timestamptz,
  ADD COLUMN IF NOT EXISTS evidence_pdf_failures smallint NOT NULL DEFAULT 0
    CHECK (evidence_pdf_failures >= 0);
COMMENT ON COLUMN disputes.evidence_pdf_attempted_at IS
  'When invoices.render last tried to render this dispute''s evidence pack PDF; the pass takes never-tried disputes first, then the longest untried. Migration 0367 (TRX-1131).';
COMMENT ON COLUMN disputes.evidence_pdf_failures IS
  'Failed evidence pack renders in a row, reset to 0 when the PDF is stored; the fifth raises one job.failed. Migration 0367 (TRX-1131).';
