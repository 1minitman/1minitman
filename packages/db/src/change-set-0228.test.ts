import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0228_messaging_upload_limits.sql (P-0803, TRX-578) on a real database: the
// messaging upload kinds' entries mirror the ruled kinds as they stood (voice_intro and chat_voice
// as voice_prompt, chat_image as photo), the other kinds are unchanged, and the descriptions say
// so. Reads only; nothing is written.

const urls = {
  migration: process.env.DATABASE_MIGRATION_URL,
  api: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0228 · messaging upload limits (P-0803)', () => {
  test('voice_intro and chat_voice mirror voice_prompt, chat_image mirrors photo, in both keys; the descriptions say so', async () => {
    const rows = await owner<{ key: string; value: Record<string, unknown>; described: boolean }[]>`
      SELECT key, value,
             description LIKE '%voice_intro and chat_voice mirror voice_prompt and chat_image mirrors photo (0228)%'
               AS described
        FROM remote_config WHERE key IN ('media.upload.mime_types', 'media.upload.max_bytes')
       ORDER BY key`;
    expect(rows).toHaveLength(2);
    for (const { value, described } of rows) {
      expect(described).toBe(true);
      expect(value.voice_intro).toEqual(value.voice_prompt);
      expect(value.chat_voice).toEqual(value.voice_prompt);
      expect(value.chat_image).toEqual(value.photo);
    }
    const [sizes, types] = rows;
    // The ruled values (0052), unchanged by 0228.
    expect(sizes!.value).toMatchObject({ voice_prompt: 2097152, photo: 15728640 });
    expect(types!.value).toMatchObject({
      voice_prompt: ['audio/ogg', 'audio/opus', 'audio/mp4', 'audio/aac'],
      photo: ['image/jpeg', 'image/png', 'image/heic', 'image/heif'],
    });
  });
});
