-- 0316 · P-1063 (TRX-839; GAP-MOD09-101): report and appeal evidence keep a frozen copy of the
-- file they point at.
--
-- A `report_evidence` row of kind `media` points (`media_id`) at the reported member's live photo
-- or clip, and the console signed that live asset; a `screenshot` row, and every `appeal_evidence`
-- row, at the member's own evidence upload. When the owner deleted the asset or a purge ran, the
-- evidence was lost, while MOD-09 and 1MM-DB-06 say report evidence holds frozen copies, kept 12
-- months after resolution. Now (coordinator's build, 26 Dec 2026):
--   * both tables gain `frozen_key`, `frozen_mime`, `frozen_at` and `frozen_state` (`copied`, or
--     `source_missing` when the source was gone): the worker job `evidence.freeze` (every 5
--     minutes; also the backfill of rows stored before this) copies the file into `originals`
--     under `e/frozen/r/<report>/<evidence>` or `e/frozen/a/<appeal>/<evidence>`, with the
--     evidence token, and records it here; erasure freezes a member's reported media in its own
--     run before their objects go;
--   * a row is still never changed, except the freeze itself (once, the four columns only) and,
--     after the freeze, `report_evidence.media_id` set to null by its key when the asset is purged
--     (ON DELETE SET NULL): `evidence_freeze_only()` replaces `forbid_mutation()` on both tables;
--   * app_worker may update the four columns and nothing else (roles.sql makes the same grant
--     after its blanket grant); the admin API already reads every column.
--
--   * Nullable columns with no default, two CHECKs each, a trigger function, grants and one job
--     row: catalogue-only changes on a live database. Safe to run a second time.
--   * Down: restore 0097's triggers (forbid_mutation()); drop evidence_freeze_only(); drop the four
--     columns and their constraints from both tables; REVOKE UPDATE ON report_evidence,
--     appeal_evidence FROM app_worker; DELETE FROM worker_jobs WHERE name = 'evidence.freeze'.

ALTER TABLE report_evidence
  ADD COLUMN IF NOT EXISTS frozen_key text,
  ADD COLUMN IF NOT EXISTS frozen_mime text,
  ADD COLUMN IF NOT EXISTS frozen_at timestamptz,
  ADD COLUMN IF NOT EXISTS frozen_state text;
ALTER TABLE appeal_evidence
  ADD COLUMN IF NOT EXISTS frozen_key text,
  ADD COLUMN IF NOT EXISTS frozen_mime text,
  ADD COLUMN IF NOT EXISTS frozen_at timestamptz,
  ADD COLUMN IF NOT EXISTS frozen_state text;

ALTER TABLE report_evidence DROP CONSTRAINT IF EXISTS report_evidence_frozen_state_check;
ALTER TABLE report_evidence ADD CONSTRAINT report_evidence_frozen_state_check
  CHECK (frozen_state IN ('copied', 'source_missing'));
ALTER TABLE report_evidence DROP CONSTRAINT IF EXISTS report_evidence_frozen_copy_check;
ALTER TABLE report_evidence ADD CONSTRAINT report_evidence_frozen_copy_check
  CHECK (frozen_state IS DISTINCT FROM 'copied' OR (frozen_key IS NOT NULL AND frozen_mime IS NOT NULL));
ALTER TABLE report_evidence DROP CONSTRAINT IF EXISTS report_evidence_frozen_key_check;
ALTER TABLE report_evidence ADD CONSTRAINT report_evidence_frozen_key_check
  CHECK (frozen_key IS NULL OR left(frozen_key, 9) = 'e/frozen/');

ALTER TABLE appeal_evidence DROP CONSTRAINT IF EXISTS appeal_evidence_frozen_state_check;
ALTER TABLE appeal_evidence ADD CONSTRAINT appeal_evidence_frozen_state_check
  CHECK (frozen_state IN ('copied', 'source_missing'));
ALTER TABLE appeal_evidence DROP CONSTRAINT IF EXISTS appeal_evidence_frozen_copy_check;
ALTER TABLE appeal_evidence ADD CONSTRAINT appeal_evidence_frozen_copy_check
  CHECK (frozen_state IS DISTINCT FROM 'copied' OR (frozen_key IS NOT NULL AND frozen_mime IS NOT NULL));
ALTER TABLE appeal_evidence DROP CONSTRAINT IF EXISTS appeal_evidence_frozen_key_check;
ALTER TABLE appeal_evidence ADD CONSTRAINT appeal_evidence_frozen_key_check
  CHECK (frozen_key IS NULL OR left(frozen_key, 9) = 'e/frozen/');

-- The rows the job still has to take.
CREATE INDEX IF NOT EXISTS idx_report_evidence_unfrozen ON report_evidence (id)
  WHERE media_id IS NOT NULL AND frozen_state IS NULL;
CREATE INDEX IF NOT EXISTS idx_appeal_evidence_unfrozen ON appeal_evidence (id)
  WHERE frozen_state IS NULL;

COMMENT ON COLUMN report_evidence.frozen_key IS 'The frozen copy of the file in originals (e/frozen/r/<report>/<evidence>), written by evidence.freeze with the evidence token; the console signs it before the live asset. P-1063, migration 0316.';
COMMENT ON COLUMN report_evidence.frozen_state IS 'copied (frozen_key holds the copy) or source_missing (the source was gone when the job came; never retried); null: not frozen yet. P-1063, migration 0316.';
COMMENT ON COLUMN appeal_evidence.frozen_key IS 'The frozen copy of the file in originals (e/frozen/a/<appeal>/<evidence>), written by evidence.freeze with the evidence token; the console signs it before the live asset. P-1063, migration 0316.';
COMMENT ON COLUMN appeal_evidence.frozen_state IS 'copied (frozen_key holds the copy) or source_missing (the source was gone when the job came; never retried); null: not frozen yet. P-1063, migration 0316.';

-- A row changes only by its freeze (once, the four frozen columns only) or, once frozen, by its
-- asset's purge (`media_id` to null through ON DELETE SET NULL); everything else is refused as by
-- forbid_mutation().
CREATE OR REPLACE FUNCTION evidence_freeze_only() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  frozen_columns constant text[] := ARRAY['frozen_key', 'frozen_mime', 'frozen_at', 'frozen_state'];
BEGIN
  IF OLD.frozen_state IS NULL AND NEW.frozen_state IS NOT NULL
     AND (to_jsonb(NEW) - frozen_columns) = (to_jsonb(OLD) - frozen_columns) THEN
    RETURN NEW;
  END IF;
  IF OLD.frozen_state IS NOT NULL
     AND (to_jsonb(OLD) ->> 'media_id') IS NOT NULL AND (to_jsonb(NEW) ->> 'media_id') IS NULL
     AND (to_jsonb(NEW) - 'media_id') = (to_jsonb(OLD) - 'media_id') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '% is append-only (% refused)', TG_TABLE_NAME, TG_OP USING ERRCODE = '42501';
END $$;
COMMENT ON FUNCTION evidence_freeze_only() IS 'BEFORE UPDATE trigger of report_evidence and appeal_evidence: only the freeze (once, frozen_* only) and, after it, media_id set to null by the asset''s purge. P-1063, migration 0316.';

DROP TRIGGER IF EXISTS trg_report_evidence_frozen ON report_evidence;
CREATE TRIGGER trg_report_evidence_frozen BEFORE UPDATE ON report_evidence
  FOR EACH ROW EXECUTE FUNCTION evidence_freeze_only();
DROP TRIGGER IF EXISTS trg_appeal_evidence_frozen ON appeal_evidence;
CREATE TRIGGER trg_appeal_evidence_frozen BEFORE UPDATE ON appeal_evidence
  FOR EACH ROW EXECUTE FUNCTION evidence_freeze_only();

-- The role statements are guarded, as a migration may run before the roles exist (CI's clean
-- database); roles.sql makes the same grant after its blanket grant.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_worker') THEN
    REVOKE UPDATE ON report_evidence, appeal_evidence FROM app_worker;
    GRANT UPDATE (frozen_key, frozen_mime, frozen_at, frozen_state)
      ON report_evidence, appeal_evidence TO app_worker;
  END IF;
END $$;

INSERT INTO worker_jobs (name, schedule, description, module, run_now_allowed, is_destructive, is_active, source_ref, cron) VALUES
 ('evidence.freeze', 'every 5 minutes',
  'Copy each report and appeal evidence file into a frozen copy in originals, so the evidence outlives the live asset',
  'A14', true, false, true, 'GAP-MOD09-101; TRX-839; P-1063', '*/5 * * * *')
ON CONFLICT (name) DO NOTHING;
