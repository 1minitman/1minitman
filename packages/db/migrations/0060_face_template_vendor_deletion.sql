-- MOD-06-API-06 (P-0416; TRX-225; MOD-06 rule 21).
--
-- Withdrawing biometric consent deletes the face template (rule 21). The API marks the row
-- (`face_templates.deleted_at`) in the withdrawal's transaction, but it cannot read the template
-- reference (TRX-199) and it does not enqueue: the marked row is the job. The worker's
-- `face_template.delete` job deletes the template at the vendor and records it here.
--
-- 1. `face_templates.vendor_deleted_at`: when the vendor confirmed the template gone (already gone
--    counts). Null while a deleted template still waits for the vendor.
-- 2. `idx_face_templates_vendor_delete`: the job's queue, only the rows still waiting.
-- 3. `worker_jobs` row `face_template.delete`, every five minutes: deletion is the member's right,
--    so it runs promptly rather than with the daily `liveness.purge` (coordinator, 12 Dec 2026).
--    Destructive, so never run on demand.
--
-- Run notes
--   * Additive; safe on a live database. The column is nullable (no rewrite); the job name follows
--     the catalogue's name CHECK (migration 0015).
--   * Down: delete the worker_jobs row; drop the index and the column.

ALTER TABLE face_templates ADD COLUMN vendor_deleted_at timestamptz;
COMMENT ON COLUMN face_templates.vendor_deleted_at IS
  'When the vendor confirmed the template deleted after a consent withdrawal (TRX-225); null while it waits';

CREATE INDEX idx_face_templates_vendor_delete ON face_templates (deleted_at)
  WHERE deleted_at IS NOT NULL AND vendor_deleted_at IS NULL;

INSERT INTO worker_jobs (name, schedule, description, module, run_now_allowed, is_destructive, source_ref, cron) VALUES
 ('face_template.delete', 'every 5 min',
  'Delete withdrawn face templates at the liveness vendor and record vendor_deleted_at', 'A12',
  false, true, 'TRX-225', '*/5 * * * *')
ON CONFLICT (name) DO NOTHING;
