import { afterAll, describe, expect, test } from 'bun:test';
import { translate, type MessageKey } from '@1minitman/i18n';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0043_email_layout_keys.sql (MOD-11-WRK-followup-email-layouts, P-0339) on a
// real database: the NT3 layout's four config keys exist as strings that only delivery reads
// (not public), and the two strings are published in en as in the bundle. The keys' values are
// not asserted: the owner sets them in hosted config (GAP-MOD11-70), and the seed leaves them
// empty. Read only.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

const KEYS = [
  'email.footer.address',
  'email.footer.legal_name',
  'email.footer.registration',
  'email.logo_url',
] as const;
const STRINGS = ['email.cta.open', 'email.safety_line'] as const;

describe.skipIf(!ready)('migration 0043: the e-mail layout keys', () => {
  test('four string keys, none public, each naming its source', async () => {
    const rows = await owner<
      { key: string; value_type: string; is_public: boolean; source_ref: string }[]
    >`
      SELECT key, value_type, is_public, source_ref FROM remote_config
       WHERE key IN ${owner(KEYS)} ORDER BY key`;
    expect(rows.map((row) => row.key)).toEqual([...KEYS]);
    for (const row of rows) {
      expect({ key: row.key, type: row.value_type, public: row.is_public }).toEqual({
        key: row.key,
        type: 'string',
        public: false,
      });
      expect(row.source_ref).toContain('NT3');
    }
  });

  test('the two strings are published in en, plain text, as in the bundle', async () => {
    const rows = await owner<{ key: string; value: string; is_icu: boolean }[]>`
      SELECT key, value, is_icu FROM i18n_strings
       WHERE locale = 'en' AND status = 'published' AND key IN ${owner(STRINGS)} ORDER BY key`;
    expect(rows.map((row) => row.key)).toEqual([...STRINGS]);
    for (const row of rows) {
      expect({ key: row.key, value: row.value, icu: row.is_icu }).toEqual({
        key: row.key,
        value: translate('en', row.key as MessageKey),
        icu: false,
      });
    }
  });
});
