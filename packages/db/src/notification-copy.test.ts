import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { TEMPLATE_COPY, templateKeys, type TemplateCode } from '@1minitman/i18n';
import { createDatabase, type Database } from './client';
import { databaseReady, TEST_TEMPLATE_CODES } from './test-env';

// MOD-11-DB-01c: migration 0034 (TRX-176) on a real PostgreSQL 16 (`pnpm services:up &&
// pnpm db:migrate && pnpm db:roles`). Read only: every template row has its en copy, published.
const url = process.env.ADMIN_DATABASE_URL;
const ready = databaseReady({ ADMIN_DATABASE_URL: url });

describe.skipIf(!ready)('the en copy of every notification template (migration 0034)', () => {
  let admin: Database;
  beforeAll(() => {
    admin = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 2 });
  });
  afterAll(async () => {
    await admin.close();
  });

  test('the templates in the database are the 47 of the copy contract', async () => {
    // Other suites add templates of their own (TEST_TEMPLATE_CODES) on the same database.
    const rows = await admin.sql<{ code: string; title_key: string; body_key: string }[]>`
      SELECT code, title_key, body_key FROM notification_templates
       WHERE code::text <> ALL(${`{${TEST_TEMPLATE_CODES.join(',')}}`}::text[])
       ORDER BY code`;
    expect(rows.map((row) => row.code)).toEqual(Object.keys(TEMPLATE_COPY));
    for (const row of rows) {
      const [title, body] = templateKeys(row.code as TemplateCode);
      expect([row.title_key, row.body_key]).toEqual([title!, body!]);
    }
  });

  test('every key of every template has a published en row; a key with arguments is ICU', async () => {
    const keys = Object.keys(TEMPLATE_COPY).flatMap((code) => templateKeys(code as TemplateCode));
    const rows = await admin.sql<{ key: string; value: string; status: string; is_icu: boolean }[]>`
      SELECT key, value, status, is_icu FROM i18n_strings
       WHERE locale = 'en' AND key IN ${admin.sql(keys)}`;
    const byKey = new Map(rows.map((row) => [row.key, row]));
    for (const key of keys) {
      const row = byKey.get(key);
      expect({ key, status: row?.status }).toEqual({ key, status: 'published' });
      expect({ key, icu: row?.is_icu }).toEqual({ key, icu: /\{[a-z_]+\}/.test(row?.value ?? '') });
    }
  });
});
