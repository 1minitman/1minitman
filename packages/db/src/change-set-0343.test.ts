import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { translate, type MessageKey } from '@1minitman/i18n';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0343_story_photo_uploads.sql (P-1179, TRX-953; GAP-MOD15-30): the story photo
// type list (JPEG only until DEC-036's re-encoder), W08's photos line and body as in the bundle,
// and the queued W08 rows given an empty `photos`. The share and its photos are proven through the
// API (stories.integration.test.ts), their deletion through the worker (cms-retention).

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

/** Section 4 of the migration, as written there. */
const section4 = () => {
  const text = readFileSync(
    join(import.meta.dir, '../migrations/0343_story_photo_uploads.sql'),
    'utf8',
  );
  return text.slice(text.lastIndexOf('-- 4 ---')).split('\n').slice(1).join('\n');
};

describe.skipIf(!ready)('0343 · story photo uploads (P-1179)', () => {
  test('web_uploads.mime_types.story_photo: JPEG only, server-only, in the forms group', async () => {
    const [row] = await owner<
      { value: unknown; is_public: boolean; value_type: string; group_key: string }[]
    >`
      SELECT value, is_public, value_type, group_key FROM remote_config
       WHERE key = 'web_uploads.mime_types.story_photo'`;
    expect(row).toEqual({
      value: ['image/jpeg'],
      is_public: false,
      value_type: 'json',
      group_key: 'forms',
    });
  });

  test('w08.photos and w08.body are published in en, ICU, as in the bundle', async () => {
    const rows = await owner<{ key: string; value: string; is_icu: boolean; status: string }[]>`
      SELECT key, value, is_icu, status FROM i18n_strings
       WHERE locale = 'en' AND key IN ('w08.photos', 'w08.body') ORDER BY key`;
    expect(rows.map((row) => ({ ...row }))).toEqual(
      (['w08.body', 'w08.photos'] as MessageKey[]).map((key) => ({
        key,
        value: translate('en', key),
        is_icu: true,
        status: 'published',
      })),
    );
    const [photos] = await owner<{ description: string }[]>`
      SELECT description FROM i18n_strings WHERE key = 'w08.photos' AND locale = 'en'`;
    expect(photos!.description).toContain('PLACEHOLDER (GAP-MOD15-38)');
  });

  test('section 4: a W08 row still to send gets an empty photos; a sent one or one with photos is kept', async () => {
    const outcome = await owner
      .begin(async (tx) => {
        const insert = async (status: string, params: Record<string, string>) => {
          const [row] = await tx<{ id: string }[]>`
            INSERT INTO notifications (template_code, channel, recipient_kind, recipient_enc,
                                       recipient_hash, locale, status, params)
            VALUES ('W08', 'email', 'story_partner', '\\x01'::bytea, sha256('p1179'::bytea),
                    'en', ${status}::delivery_status_t, ${tx.json(params)})
            RETURNING id::text AS id`;
          return row!.id;
        };
        const queued = await insert('queued', { token_enc: 'c2VhbGVk' });
        const sent = await insert('sent', { token_enc: 'c2VhbGVk' });
        const counted = await insert('queued', { token_enc: 'c2VhbGVk', photos: ' It includes' });
        await tx.unsafe(section4());
        await tx.unsafe(section4());
        const rows = await tx<{ id: string; params: Record<string, string> }[]>`
          SELECT id::text AS id, params FROM notifications WHERE id IN (${queued}, ${sent}, ${counted})`;
        const by = new Map(rows.map((row) => [row.id, row.params]));
        const result = [by.get(queued), by.get(sent), by.get(counted)];
        throw Object.assign(new Error('rollback'), { result });
      })
      .catch((error: { result?: unknown }) => error.result);
    expect(outcome).toEqual([
      { token_enc: 'c2VhbGVk', photos: '' },
      { token_enc: 'c2VhbGVk' },
      { token_enc: 'c2VhbGVk', photos: ' It includes' },
    ]);
  });
});
