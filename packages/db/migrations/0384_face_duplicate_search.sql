-- 0384 · P-1467 (TRX-1242; GAP-MOD06-36, GAP-MOD06-22; coordinator, 2 Jan 2027): the face duplicate
-- signal of the AWS face check.
-- Phase: expand; one nullable column and its index, one CHECK widened, two remote_config rows;
-- nothing else.
--
-- When a face check passes, the worker's liveness.template keeps the member's AWS FaceId in
-- face_templates (P-1360, P-1362). With this, it also searches the face collection with that FaceId
-- (SearchFaces) and flags every other account whose kept face is similar, for a person to review:
-- an identity_links 'face' row (A11d's duplicates review), and, when that account is banned or its
-- face is kept for a ban, the session goes to manual review and a 'banned_face_match' trust signal
-- is written. It never rejects, bans or changes a status: a human decides. It runs only with the
-- AWS face collection configured (GAP-MOD06-19); production use also waits on GAP-MOD06-39 (the
-- biometric notice must name these checks; owner and counsel).
--
-- face_templates.vendor_face_ref_hash: SHA-256 of the vendor's face reference (for AWS, the
-- collection's FaceId), so a FaceId SearchFaces returns maps to its member without opening every
-- sealed reference. An AWS identifier, not biometric data (coordinator). Cleared with the template:
-- when the vendor deletion runs, and by erasure unless a ban keeps the template. No backfill: no
-- AWS template exists before the account does.
--
-- trust_signals.signal gains 'banned_face_match': evidence for a human, never an automatic action.
-- Its weight is trust.signal_weights' (0098), seeded at 1 like every other signal and set by an
-- admin in A24; an admin's edit of that row is kept.
--
-- verification.duplicate_face_threshold: SearchFaces' FaceMatchThreshold, 80 (AWS's default).
-- It only flags for review, so it is seeded set (coordinator, 2 Jan 2027); an admin changes it in
-- A24. JSON null turns the search off.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0361.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts and the
--     migrations manifest.
--   * Down: DROP INDEX idx_face_templates_ref_hash; ALTER TABLE face_templates DROP COLUMN
--     vendor_face_ref_hash; the signal CHECK as in the baseline (after deleting any
--     'banned_face_match' rows); DELETE the threshold key; remove 'banned_face_match' from
--     trust.signal_weights.

ALTER TABLE face_templates ADD COLUMN IF NOT EXISTS vendor_face_ref_hash bytea;
COMMENT ON COLUMN face_templates.vendor_face_ref_hash IS
  'P-1467 (TRX-1242, GAP-MOD06-36): SHA-256 of the vendor face reference (the AWS FaceId), so a face the duplicate search returns maps to its member. Not biometric data. Cleared with the template (vendor deletion; erasure unless kept for a ban). Worker only (TRX-199).';
CREATE INDEX IF NOT EXISTS idx_face_templates_ref_hash ON face_templates (vendor_face_ref_hash)
  WHERE vendor_face_ref_hash IS NOT NULL;

ALTER TABLE trust_signals DROP CONSTRAINT IF EXISTS trust_signals_signal_check;
ALTER TABLE trust_signals ADD CONSTRAINT trust_signals_signal_check CHECK (signal IN (
  'no_show', 'didnt_feel_right', 'money_report', 'scam_report', 'carrier_clear', 'sim_swap',
  'verified', 'long_tenure', 'blocked_by_many', 'banned_face_match'));

UPDATE remote_config
   SET value = value || '{"banned_face_match": 1}'::jsonb
 WHERE key = 'trust.signal_weights' AND jsonb_typeof(value) = 'object'
   AND NOT (value ? 'banned_face_match');

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('verification.duplicate_face_threshold', '80', 'number',
   'Similarity (0 to 100) at or above which another account''s kept face is flagged to review as a possible duplicate (never an automatic decision). Not set: no search (GAP-MOD06-36)',
   false, 'TRX-1242', 0, 100, 'percent', 'badge-rules')
ON CONFLICT (key) DO NOTHING;
