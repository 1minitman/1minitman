-- 0111 · MOD-04-API-followup-evidence-upload-kind (P-0503; TRX-292; GAP-MOD04-27, GAP-MOD09-61; coordinator
-- 14 Dec 2026). Phase: expand. The member may upload `evidence` (an ID for an age check, an
-- appeal's screenshot) through `POST /v1/media/upload-url`; this migration holds its limits.
--
-- 1. `media.upload.mime_types` and `media.upload.max_bytes` take an optional `evidence` entry
--    next to the profile kinds. No value is sourced (an ID may need PDF; that is not ours to
--    guess), so none is written: while the entries are absent, an evidence upload answers 503
--    and the profile kinds work as before. Only the keys' descriptions change here.
-- 2. `appeals.evidence_max`: how many evidence files one appeal may carry (TRX-101). Seeded not
--    set (JSON null): appeal evidence answers 503 until an owner sets it. Group `safety`, as the
--    other appeals keys (0065).
--
-- All three are owner items (GAP-MOD04-27, PLACEHOLDER).
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse the new row (as for 0007).
--   * Additive; safe to run a second time. ON CONFLICT keeps a value already edited in A31; the
--     description updates leave the values as they are.

-- 1 ------------------------------------------------------------------------------------------
UPDATE remote_config
   SET description = 'Media types accepted per upload kind by POST /v1/media/upload-url; another type is refused (415). The optional evidence entry (ID documents, appeal screenshots) is set by the owner; while absent, evidence uploads answer 503'
 WHERE key = 'media.upload.mime_types';
UPDATE remote_config
   SET description = 'Largest declared upload in bytes per kind (at most 104857600, the media_assets ceiling); larger is refused (413). The optional evidence entry is set by the owner; while absent, evidence uploads answer 503'
 WHERE key = 'media.upload.max_bytes';

-- 2 ------------------------------------------------------------------------------------------
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('appeals.evidence_max', 'null', 'int',
   'Most evidence files one appeal may carry (not set: appeal evidence is refused until the owner sets it)',
   true, 'TRX-101, P-0503', 1, NULL, 'files', 'safety')
ON CONFLICT (key) DO NOTHING;
