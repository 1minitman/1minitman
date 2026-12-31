-- 0360 · MOD-06 (P-1345; TRX-1120; GAP-MOD06-19, GAP-MOD06-35): the two pass marks of the AWS face
-- check, admin-managed and not set. Phase: expand; data only.
--
-- AWS gives no number for either. Face Liveness: "Customers should make this decision after
-- testing Liveness performance with various confidence score thresholds" (Rekognition developer
-- guide, Face Liveness); face search: "The default value is 80%" for FaceMatchThreshold, and for a
-- decision that affects access AWS recommends a human review (API reference, SearchFacesByImage,
-- CompareFaces). So both are seeded as JSON null, "not set" (remote_config's table comment), and
-- while a key is null nothing passes by itself: a succeeded liveness session goes to review, a
-- face found in a photo goes to manual review (coordinator, 31 Dec 2026). The owner sets each
-- value after testing (GAP-MOD06-35). Bounds 0..100, AWS's score range.
--
--   verification.liveness_pass_confidence: the Face Liveness confidence at or above which a
--     succeeded session passes (MOD-06-API-04, B5).
--   media.face_match_threshold: the similarity at or above which a photo's face is the verified
--     member's (FaceMatchThreshold; MOD-04 face match, built by P-1345's second part).
--
-- Run notes
--   * Data only; safe on a live database and to run a second time (a value an editor set is kept).
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0257.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts and the
--     migrations manifest.
--   * Down: delete the two keys.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('verification.liveness_pass_confidence', 'null', 'number',
   'Face check confidence (0 to 100) at or above which a succeeded AWS session passes. Not set: every session goes to review (GAP-MOD06-35)',
   false, 'TRX-1120', 0, 100, 'percent', 'badge-rules'),
  ('media.face_match_threshold', 'null', 'number',
   'Similarity (0 to 100) at or above which a face in a photo is the verified member''s. Not set: every match goes to manual review (GAP-MOD06-35)',
   false, 'TRX-1120', 0, 100, 'percent', 'presence')
ON CONFLICT (key) DO NOTHING;
