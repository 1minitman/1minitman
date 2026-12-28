-- 0343 · P-1179 (TRX-953; GAP-MOD15-30), as ruled by api-coordinator on 28 Dec 2026.
-- Phase: expand; one config seed, one new string, one string and the queued W08 rows brought in
-- line. No table change.
--
-- A story share ([WEB W27]) may now attach up to 3 photos: `POST /public/v1/uploads` with purpose
-- `story_photo` (already in `web_uploads.purpose`'s CHECK since the baseline), then `photo_ids` on
-- `POST /public/v1/stories/submissions`, attached to the share's `contact_submissions` row.
--
-- 1. `web_uploads.mime_types.story_photo`: `image/jpeg` ONLY. W27 lists JPG, PNG, HEIC and WebP,
--    but only a JPEG has its metadata (EXIF, GPS) stripped before it is marked clean; the other
--    three keep theirs until images are re-encoded with `sharp` (DEC-036, GAP-MOD14-37). Widening
--    the list after that lands is a config change, not a migration. Server-only, admin-editable;
--    the list can only narrow what `web_uploads.mime_type`'s CHECK takes. The size cap is the
--    shared `web_uploads.max_bytes` (5 MiB).
-- 2. `w08.photos` (en, ICU, `{count}`): the line W08 gains when the share has photos, so that a
--    partner's confirmation covers them (coordinator, 28 Dec 2026). The API renders it and passes
--    it as W08's new `photos` argument. PLACEHOLDER copy (GAP-MOD15-38), not the owner's text.
-- 3. `w08.body` (en) takes `{photos}`: empty for a share without photos, so its words are
--    unchanged then. Only a row still holding 0034's text is changed (an edited one is kept).
-- 4. W08 rows not yet sent get `photos` = '' in their params: delivery fails a row whose copy
--    names an argument the row lacks (`render_failed:photos`), and they were queued without it.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse the new row (as for 0007).
--   * Safe to run a second time.
--   * Down: DELETE FROM remote_config WHERE key = 'web_uploads.mime_types.story_photo';
--     DELETE FROM i18n_strings WHERE key = 'w08.photos'; set w08.body back to 0034's text (only
--     once no W08 row waits with a non-empty `photos`); the `photos` param left on rows is unused.

-- 1 ------------------------------------------------------------------------------------------
INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref, min_value, max_value, unit, group_key) VALUES
  ('web_uploads.mime_types.story_photo', '["image/jpeg"]', 'json',
   'Media types a story share photo may have; another type is refused (415). JPEG only until images are re-encoded (DEC-036)',
   false, 'TRX-953; P-1179; [WEB W27]; GAP-MOD15-30', NULL, NULL, NULL, 'forms')
ON CONFLICT (key) DO NOTHING;

-- 2 ------------------------------------------------------------------------------------------
INSERT INTO i18n_strings (key, locale, value, status, is_icu, description) VALUES
  ('w08.photos', 'en',
   '{count, plural, one {It includes # photo, and confirming agrees to it being used too.} other {It includes # photos, and confirming agrees to them being used too.}}',
   'published', true,
   'W08 photos line: {count} photos the shared story includes; passed as W08''s {photos}. PLACEHOLDER (GAP-MOD15-38): not the owner''s text (P-1179).')
ON CONFLICT (key, locale) DO NOTHING;

-- 3 ------------------------------------------------------------------------------------------
UPDATE i18n_strings
   SET value = 'Your partner shared your story with us.{photos} Confirm you’re happy for it to be used: {link}',
       description = 'W08 body: {photos} the photos line (w08.photos) or empty, {link} the confirm link. Provisional (GAP-MOD11-05); {photos} added by P-1179'
 WHERE key = 'w08.body' AND locale = 'en'
   AND value = 'Your partner shared your story with us. Confirm you’re happy for it to be used: {link}';

-- 4 ------------------------------------------------------------------------------------------
UPDATE notifications
   SET params = params || jsonb_build_object('photos', '')
 WHERE template_code = 'W08' AND status IN ('queued', 'batched', 'throttled')
   AND NOT params ? 'photos';
