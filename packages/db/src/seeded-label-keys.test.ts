import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { translate, type MessageKey } from '@1minitman/i18n';
import postgres from 'postgres';
import { databaseReady, TEST_COUNTRY_CODES } from './test-env';

// P-0951 (TRX-726; coordinator, 24 Dec 2026): every catalogue key a seeded row names is in the en
// bundle, so no client shows a bare key ("ind.other", "q.diet" did). The columns are found, not
// listed: every text column named `*_key` on a public table, so a new one is held to this too.
// Columns that name an identifier, not copy, are left out by name. Read only, as the migration
// owner (the one role that can read every table).
const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });

/** Identifiers, not copy: a permission or an entitlement is named, never shown. */
const IDENTIFIER_COLUMNS = new Set(['permission_key', 'entitlement_key']);
/** A catalogue key: dotted lower-case segments (a storage path or a hash is not one). */
const CATALOGUE_KEY = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/;
/** The test countries other suites add (`TEST_COUNTRY_CODES`, Q-codes), by their name keys. */
const TEST_COUNTRY_KEYS = new Set(
  TEST_COUNTRY_CODES.map((code) => `country.${code.toLowerCase()}`),
);
/**
 * Rows other suites write while this one runs, some kept after (append-only tables, a country
 * still referenced): a key with a test segment, or a test country's name.
 */
const madeByATest = (key: string) =>
  TEST_COUNTRY_KEYS.has(key) || key.split('.').some((part) => /^test[._]?/.test(part));

describe.skipIf(!ready)('seeded label keys (P-0951)', () => {
  let db: postgres.Sql;
  beforeAll(() => {
    db = postgres(url ?? '', { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    await db.end();
  });

  test('every key a seeded row names in a *_key column is in the en catalogue', async () => {
    const columns = await db<{ table: string; column: string }[]>`
      SELECT c.table_name AS table, c.column_name AS column
        FROM information_schema.columns c
        JOIN information_schema.tables t
          ON t.table_schema = c.table_schema AND t.table_name = c.table_name
       WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
         AND c.column_name LIKE '%\\_key' AND c.data_type IN ('text', 'character varying')
       ORDER BY 1, 2`;
    const missing: string[] = [];
    let checked = 0;
    for (const { table, column } of columns) {
      if (IDENTIFIER_COLUMNS.has(column)) continue;
      const rows = await db.unsafe<{ key: string }[]>(
        `SELECT DISTINCT "${column}"::text AS key FROM public."${table}" WHERE "${column}" IS NOT NULL`,
      );
      for (const { key } of rows) {
        if (!CATALOGUE_KEY.test(key) || madeByATest(key)) continue;
        checked += 1;
        if (translate('en', key as MessageKey) === undefined)
          missing.push(`${table}.${column}: ${key}`);
      }
    }
    // The seeds name hundreds of keys; a reader that found none would pass for the wrong reason.
    expect(checked).toBeGreaterThan(400);
    expect(missing).toEqual([]);
  });
});
