-- 0228 · MOD-08-API-followup-messaging-uploads (P-0803; TRX-578), as ruled by api-coordinator
-- on 21 Dec 2026. Phase: expand; data only.
--
-- `POST /v1/media/upload-url` now takes the messaging kinds: `voice_intro` (an intro voice note,
-- rule 3), `chat_voice` and `chat_image` (chat attachments). Like `evidence` (0111) each has its
-- own entry in `media.upload.mime_types` and `media.upload.max_bytes`, and answers 503 while that
-- entry is cleared. No new value is invented: each mirrors an already ruled, admin-tunable kind,
-- copied from the value in force when this runs.
--   * voice_intro and chat_voice mirror voice_prompt (0052: Ogg, Opus, MP4 and AAC audio, at most
--     2 MiB). All three are capped in length elsewhere (`intro.voice_max_seconds`,
--     `chat.voice_max_seconds`), and iOS records MP4 audio, so an Ogg-only list would refuse iPhones.
--   * chat_image mirrors photo (0052: JPEG, PNG, HEIC and HEIF, at most 15 MiB).
-- An upload of these kinds stays unprocessed until `media.process` handles them (P-0804,
-- GAP-MOD08-25 and -58), and an unprocessed asset cannot be sent in an intro or a chat.
--
-- Run notes
--   * The migrator session must not carry app.env = 'production': the four-eyes trigger on
--     remote_config would refuse the change (as for 0111).
--   * Additive; safe to run a second time. An entry already present (added in A31) is kept, and a
--     mirrored kind that is not set leaves its copy unset too.
--   * Down: remove the three entries from both keys.

UPDATE remote_config
   SET description = 'Media types accepted per upload kind by POST /v1/media/upload-url; another type is refused (415). The evidence entry (ID documents, appeal screenshots and PDFs) is cleared to stop evidence uploads (503); voice_intro and chat_voice mirror voice_prompt and chat_image mirrors photo (0228), each cleared to stop that kind (503)',
       value = value
               || CASE WHEN value ? 'voice_intro' OR NOT value ? 'voice_prompt' THEN '{}'::jsonb
                       ELSE jsonb_build_object('voice_intro', value -> 'voice_prompt') END
               || CASE WHEN value ? 'chat_voice' OR NOT value ? 'voice_prompt' THEN '{}'::jsonb
                       ELSE jsonb_build_object('chat_voice', value -> 'voice_prompt') END
               || CASE WHEN value ? 'chat_image' OR NOT value ? 'photo' THEN '{}'::jsonb
                       ELSE jsonb_build_object('chat_image', value -> 'photo') END
 WHERE key = 'media.upload.mime_types';

UPDATE remote_config
   SET description = 'Largest declared upload in bytes per kind (at most 104857600, the media_assets ceiling); larger is refused (413). The evidence entry is cleared to stop evidence uploads (503); voice_intro and chat_voice mirror voice_prompt and chat_image mirrors photo (0228), each cleared to stop that kind (503)',
       value = value
               || CASE WHEN value ? 'voice_intro' OR NOT value ? 'voice_prompt' THEN '{}'::jsonb
                       ELSE jsonb_build_object('voice_intro', value -> 'voice_prompt') END
               || CASE WHEN value ? 'chat_voice' OR NOT value ? 'voice_prompt' THEN '{}'::jsonb
                       ELSE jsonb_build_object('chat_voice', value -> 'voice_prompt') END
               || CASE WHEN value ? 'chat_image' OR NOT value ? 'photo' THEN '{}'::jsonb
                       ELSE jsonb_build_object('chat_image', value -> 'photo') END
 WHERE key = 'media.upload.max_bytes';
