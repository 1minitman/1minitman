import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { translate, type MessageKey } from '@1minitman/i18n';
import { createDatabase, type Database } from './client';
import { databaseReady } from './test-env';

// P-0905 (TRX-680; coordinator, 23 Dec 2026): the billing web app shows a plan's name, tagline and
// key perks from the catalogue keys its row holds (`GET /v1/plans`), and skips a key the bundle
// lacks rather than show nothing useful. So every key a plan row names must be in the en
// catalogue: a missing one fails here instead of vanishing from the page. Read only.
const url = process.env.ADMIN_DATABASE_URL;
const ready = databaseReady({ ADMIN_DATABASE_URL: url });

describe.skipIf(!ready)('the en copy of every plan (P-0905)', () => {
  let admin: Database;
  beforeAll(() => {
    admin = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 1 });
  });
  afterAll(async () => {
    await admin.close();
  });

  test('every name, tagline and key perk a plan row names is in the en catalogue', async () => {
    const rows = await admin.sql<
      { code: string; name_key: string; tagline_key: string | null; key_perk_keys: string[] }[]
    >`SELECT code, name_key, tagline_key, key_perk_keys FROM plans ORDER BY rank`;
    expect(rows.map((row) => row.code)).toEqual(['free', 'premium', 'gold']);
    const missing = rows.flatMap((row) =>
      [row.name_key, row.tagline_key, ...row.key_perk_keys]
        .filter((key): key is string => key !== null)
        .filter((key) => translate('en', key as MessageKey) === undefined)
        .map((key) => `${row.code}: ${key}`),
    );
    expect(missing).toEqual([]);
  });
});
