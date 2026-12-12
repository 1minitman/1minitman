import { afterAll, describe, expect, test } from 'bun:test';
import { ARGUMENT_COPY, translate, type MessageKey } from '@1minitman/i18n';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0039_new_sign_in_fallback_copy.sql (MOD-03-API-followup-email-copy-args,
// P-0309) on a real database: N18's fallback copy for `device` and `city` is published in en,
// plain text, equal to the bundle and marked provisional for the owner's copy review
// (GAP-MOD03-90). The sign-in store reads these when the device's model or city is not known.
// Read only.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

const N18_KEYS = Object.entries(ARGUMENT_COPY)
  .filter(([, copy]) => copy.template === 'N18')
  .map(([key]) => key);

describe.skipIf(!ready)("migration 0039: N18's fallback copy", () => {
  test('the four N18 fallbacks are published in en, plain text, as in the bundle', async () => {
    expect([...N18_KEYS].sort()).toEqual([
      'n18.city.unknown',
      'n18.device.unknown.android',
      'n18.device.unknown.ios',
      'n18.device.unknown.other',
    ]);
    const rows = await owner<
      { key: string; value: string; is_icu: boolean; description: string }[]
    >`
      SELECT key, value, is_icu, description FROM i18n_strings
       WHERE locale = 'en' AND status = 'published' AND key IN ${owner(N18_KEYS)}
       ORDER BY key`;
    expect(rows.map((row) => row.key)).toEqual([...N18_KEYS].sort());
    for (const row of rows) {
      expect({ key: row.key, value: row.value }).toEqual({
        key: row.key,
        value: translate('en', row.key as MessageKey),
      });
      expect(row.is_icu).toBe(false);
      expect(row.description).toContain('GAP-MOD03-90');
    }
  });
});
