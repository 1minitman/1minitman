-- 0385 · P-1477 (TRX-1252; GAP-MOD06-39; coordinator, 2 Jan 2027): the face duplicate search stays off
-- until the biometric notice names it.
-- Phase: expand; one remote_config row, nothing else.
--
-- 0384 (P-1467) made the worker search the face collection for similar faces after each passed
-- AWS face check. The member consents at B3 to a biometric notice that is not written yet, so
-- nothing the member accepts names that search (GAP-MOD06-39, owner and counsel). This switch holds
-- it off in code, not by procedure:
--
--   verification.duplicate_face_search_enabled   bool, false
--     false: liveness.template makes no SearchFaces call at all, in every environment.
--     true: the search runs as 0384 describes. Staging and tests may set it; production only after
--     GAP-MOD06-39 closes (MOD-19 section 3.1).
--
-- An admin setting like any other: changed in A24 under the remote_config permission, audited,
-- with production changes approved (the four-eyes trigger). Its description is the A24 note, a
-- PLACEHOLDER of ours until the owner words it.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production' (the remote_config four-eyes
--     trigger), as for 0361.
--   * After this file, regenerate packages/db/src/generated/remote-config-keys.ts and the
--     migrations manifest.
--   * Down: DELETE FROM remote_config WHERE key = 'verification.duplicate_face_search_enabled'.

INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('verification.duplicate_face_search_enabled', 'false', 'bool',
   'Search the face collection for similar faces after a face check, to flag possible duplicates for review. Requires the biometric notice (GAP-MOD06-39) before enabling. PLACEHOLDER note',
   false, 'TRX-1252', NULL, NULL, NULL, 'badge-rules')
ON CONFLICT (key) DO NOTHING;
