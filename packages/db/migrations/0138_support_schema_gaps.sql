-- 0138 · MOD-14-DB-01 (P-0537; TRX-322): the Support module's accepted schema gaps not yet applied.
--
-- 1. `web_uploads.scan` (GAP-MOD14-15; TRX-087, superseded by DEC-036 option (2)): only document
--    uploads are scanned, by ClamAV started on demand by the worker; images are re-encoded with
--    `sharp` instead. Seeded by MOD-14 (LOG-03 §3.3, TRX-058). It takes an upload id, so it
--    cannot be run from the Jobs page; no cron. The handler is MOD-14's worker task: until then
--    the job is listed in the worker's pending jobs.
--
-- Not here (coordinator, 15 Dec 2026): `unaccent` for accent-insensitive help search (GAP-MOD14-06,
-- TRX-085) waits for the extension to be confirmed on the hosted database, and the API folds
-- accents in the query meanwhile; the support topics (GAP-MOD14-20), `help.min_votes_for_rate`
-- (GAP-MOD14-21) and the member row-level policies (GAP-MOD14-19) are raised, not guessed.
-- Already applied: GAP-MOD14-08 and -14 (0007).
--
-- Run notes
--   * One catalogue row; no data changes. Safe on a live database; re-running changes nothing.
--   * Down: DELETE FROM worker_jobs WHERE name = 'web_uploads.scan'.

INSERT INTO worker_jobs
  (name, schedule, description, module, run_now_allowed, is_destructive, is_active, source_ref, cron)
VALUES
  ('web_uploads.scan', 'on upload complete',
   'Scan a document upload with ClamAV; images are re-encoded instead (DEC-036)',
   'A29', false, false, true, 'TR §6.1; TRX-087; DEC-036; P-0537', NULL)
ON CONFLICT (name) DO NOTHING;
