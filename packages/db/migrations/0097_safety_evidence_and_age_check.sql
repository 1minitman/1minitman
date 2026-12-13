-- 0097 · MOD-09-DB-01 (P-0479; TRX-273; GAP-MOD09-01, GAP-MOD09-08; coordinator 13 Dec 2026).
-- Phase: expand. Two columns, two config keys, a group backfill, and the evidence tables made
-- append-only for the member API.
--
-- 1. Age check (GAP-MOD09-01, TRX-102): `age_verification_requests` gains the document the
--    member sent (`media_id`, media kind `evidence`, kept until the decision) and when they sent
--    it (`submitted_at`), so a request can reopen on the upload. As the gap's DDL.
--
-- 2. Constants (GAP-MOD09-08, TRX-052): the two keys with a sourced value are seeded:
--    `evidence.viewer_idle_minutes` 10 ([ADM A14]: the evidence viewer closes after 10 idle
--    minutes) and `reports.evidence_message_count` 50 ([UF §15.11]: a chat report freezes the
--    last 50 messages). No bounds: none is sourced. Not public: the admin console and the member
--    API read them. `reports.screenshots_max`, `appeals.evidence_max` and the money-report
--    auto-restrict threshold have no value yet (TRX-101) and are not seeded. MOD-09's existing
--    keys join the `safety` group with their units, where no group or unit is set yet.
--
-- 3. Evidence (1MM-DB-05; coordinator): `report_evidence` and `appeal_evidence` are frozen
--    copies. The member API only adds rows (the grants are in roles.sql), and only to its own
--    report or appeal: row-level security with an INSERT policy checks the parent's member; a
--    screenshot (on a report, or any appeal row) must also be the member's own upload, while a
--    report may freeze another member's media as kind `media`. A row is never changed: a
--    `forbid_mutation()` trigger refuses UPDATE for every role. DELETE stays possible for the
--    cascade from `reports` and `appeals` and for the worker's 12-month purge. The admin API and
--    the worker log in with BYPASSRLS.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse the new rows (as for 0007).
--   * Nullable columns with no default and empty-table policies: catalogue-only changes.
--   * Safe to run a second time.
--   * Down: drop the policies, the triggers, the two columns and the two keys; disable RLS on
--     both evidence tables; re-run roles.sql from the previous release.

-- 1 ------------------------------------------------------------------------------------------
ALTER TABLE age_verification_requests
  ADD COLUMN IF NOT EXISTS media_id uuid REFERENCES media_assets(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS submitted_at timestamptz;
COMMENT ON COLUMN age_verification_requests.media_id IS 'The ID document the member sent (media kind evidence; opened only under conversations.read_reported; deleted on decision). GAP-MOD09-01, migration 0097.';
COMMENT ON COLUMN age_verification_requests.submitted_at IS 'When the member sent the document; the request reopens for review. GAP-MOD09-01, migration 0097.';

-- 2 ------------------------------------------------------------------------------------------
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, unit, group_key) VALUES
  ('evidence.viewer_idle_minutes', '10', 'int', 'Minutes of inactivity after which the console evidence viewer closes', false, 'A14', 'minutes', 'safety'),
  ('reports.evidence_message_count', '50', 'int', 'How many of the newest messages a chat report freezes as evidence', false, 'UF §15.11', 'messages', 'safety')
ON CONFLICT (key) DO NOTHING;

UPDATE remote_config SET group_key = 'safety'
 WHERE key IN ('block.undo_seconds', 'block.rematch_hours', 'appeals.sla_hours', 'appeals.window_days',
               'cases.claim_timeout_minutes', 'safety.sanctions_ladder')
   AND group_key IS NULL;
UPDATE remote_config SET unit = 'seconds' WHERE key = 'block.undo_seconds' AND unit IS NULL;
UPDATE remote_config SET unit = 'hours' WHERE key IN ('block.rematch_hours', 'appeals.sla_hours') AND unit IS NULL;
UPDATE remote_config SET unit = 'days' WHERE key = 'appeals.window_days' AND unit IS NULL;
UPDATE remote_config SET unit = 'minutes' WHERE key = 'cases.claim_timeout_minutes' AND unit IS NULL;

-- 3 ------------------------------------------------------------------------------------------
ALTER TABLE report_evidence ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS report_evidence_member_add ON report_evidence;
CREATE POLICY report_evidence_member_add ON report_evidence FOR INSERT
  WITH CHECK (EXISTS (SELECT 1 FROM reports r
                       WHERE r.id = report_evidence.report_id
                         AND r.reporter_id = app_current_user_id())
              AND (report_evidence.kind <> 'screenshot'
                   OR EXISTS (SELECT 1 FROM media_assets m
                               WHERE m.id = report_evidence.media_id
                                 AND m.user_id = app_current_user_id())));

ALTER TABLE appeal_evidence ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS appeal_evidence_member_add ON appeal_evidence;
CREATE POLICY appeal_evidence_member_add ON appeal_evidence FOR INSERT
  WITH CHECK (EXISTS (SELECT 1 FROM appeals a
                       WHERE a.id = appeal_evidence.appeal_id
                         AND a.user_id = app_current_user_id())
              AND EXISTS (SELECT 1 FROM media_assets m
                           WHERE m.id = appeal_evidence.media_id
                             AND m.user_id = app_current_user_id()));

DROP TRIGGER IF EXISTS trg_report_evidence_frozen ON report_evidence;
CREATE TRIGGER trg_report_evidence_frozen BEFORE UPDATE ON report_evidence
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
DROP TRIGGER IF EXISTS trg_appeal_evidence_frozen ON appeal_evidence;
CREATE TRIGGER trg_appeal_evidence_frozen BEFORE UPDATE ON appeal_evidence
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

COMMENT ON TABLE report_evidence IS 'Frozen copies of evidence (messages, profile, call time/duration, screenshots), kept 12 months. Append-only for the member API: INSERT only, on its own report, a screenshot only of its own upload (RLS); never updated (trigger); deleted by cascade or the worker purge (migration 0097, TRX-273).';
COMMENT ON TABLE appeal_evidence IS 'Screenshots sent with an appeal, opened like reported evidence. Append-only for the member API: INSERT only, on its own appeal and its own upload (RLS); never updated (trigger); deleted by cascade or the worker purge (migration 0097, TRX-273).';
