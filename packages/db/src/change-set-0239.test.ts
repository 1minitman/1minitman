import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0239_push_templates_write_the_inbox.sql (P-0831, TRX-605): MOD-11 rule 3, "an
// inbox row is written for every push", on the template catalogue the deliverer reads. Read-only.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0239: every push writes the inbox (MOD-11 rule 3)', () => {
  test('rule 3: every template that can push also lists in_app, the four seeded push-only ones included', async () => {
    const pushOnly = await owner<{ code: string }[]>`
      SELECT code FROM notification_templates
       WHERE 'push' = ANY(channels) AND NOT ('in_app' = ANY(channels))
       ORDER BY code`;
    expect(pushOnly.map((t) => t.code)).toEqual([]);
    const four = await owner<{ code: string; channels: string[] }[]>`
      SELECT code, channels::text[] AS channels FROM notification_templates
       WHERE code IN ('N10', 'N25', 'N33', 'N34') ORDER BY code`;
    expect(four.map((t) => [t.code, t.channels])).toEqual([
      ['N10', ['push', 'in_app']],
      ['N25', ['push', 'in_app']],
      ['N33', ['push', 'in_app']],
      ['N34', ['push', 'in_app']],
    ]);
  });

  test('the inbox has the copy it renders: each of the four has its en title and body published', async () => {
    const keys = await owner<{ key: string }[]>`
      SELECT s.key FROM notification_templates t
        JOIN i18n_strings s ON s.key IN (t.title_key, t.body_key)
                           AND s.locale = 'en' AND s.status = 'published'
       WHERE t.code IN ('N10', 'N25', 'N33', 'N34')
       ORDER BY s.key`;
    expect(keys.map((k) => k.key)).toEqual([
      'n10.body',
      'n10.title',
      'n25.body',
      'n25.title',
      'n33.body',
      'n33.title',
      'n34.body',
      'n34.title',
    ]);
  });
});
