import { afterAll, describe, expect, test } from 'bun:test';
import { and, desc, eq } from 'drizzle-orm';
import postgres from 'postgres';
import { createDatabase } from './client';
import { i18nPublishes } from './schema';
import { databaseReady, TEST_COUNTRY_CODES, TEST_DIAL_CODE, TEST_LANGUAGE_CODE } from './test-env';
import { withAdminTx } from './transactions';

// Proves migration 0015 (MOD-02-DB-02, TRX-127) on a real database: the publish record of TRX-082,
// the i18n.publish job and the English names of the seeded languages and countries (TRX-036).
// Rows written here are synthetic and rolled back.
const url = process.env.ADMIN_DATABASE_URL;
const ready = databaseReady({ ADMIN_DATABASE_URL: url });

describe.skipIf(!ready)('migration 0015: translation publishes and English names', () => {
  const sql = postgres(url ?? '', { max: 1, onnotice: () => {} });
  const database = createDatabase({
    url: url ?? '',
    surface: 'admin',
    appEnv: 'staging',
    max: 2,
    applicationName: 'db-tests',
  });
  afterAll(async () => {
    await sql.end();
    await database.close();
  });

  /** Runs `run` in an admin transaction that is always rolled back; assertion failures surface. */
  const rolledBack = async (run: Parameters<typeof withAdminTx>[1]) => {
    const rollback = new Error('rollback');
    await withAdminTx(database, async (tx) => {
      await run(tx);
      throw rollback;
    }).catch((error: unknown) => {
      if (error !== rollback) throw error;
    });
  };

  const digest = new Uint8Array(32).fill(7);
  const publish = (locale: 'en' | 'pcm' | 'fr', version: number, sha256 = digest) => ({
    locale,
    version,
    stringsCount: 53,
    storageKey: `i18n/${locale}/v${String(version)}.json`,
    sha256,
  });

  test('a publish is recorded per locale and version, the newest one live', async () => {
    await rolledBack(async (tx) => {
      // Versions this test uses are far above any real publish, so the newest row is ours.
      await tx.insert(i18nPublishes).values([publish('fr', 900_001), publish('fr', 900_002)]);
      const [live] = await tx
        .select()
        .from(i18nPublishes)
        .where(eq(i18nPublishes.locale, 'fr'))
        .orderBy(desc(i18nPublishes.version))
        .limit(1);
      expect(live).toMatchObject({ locale: 'fr', version: 900_002, stringsCount: 53 });
      expect(live?.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(live?.publishedAt).toBeInstanceOf(Date);
      expect(live?.publishedBy).toBeNull();
      expect(Array.from(live?.sha256 ?? [])).toEqual(Array.from(digest));
    });
  });

  test.each([
    [
      'the same version twice for a locale',
      [publish('en', 900_003), publish('en', 900_003)],
      '23505',
    ],
    ['a version of zero', [publish('en', 0)], '23514'],
    ['a negative count', [{ ...publish('en', 900_004), stringsCount: -1 }], '23514'],
    ['a digest that is not 32 bytes', [publish('en', 900_005, new Uint8Array(31))], '23514'],
    [
      'a locale the app does not have',
      [{ ...publish('en', 900_006), locale: 'de' as 'en' }],
      '23514',
    ],
  ])('refuses %s', async (_, rows, code) => {
    const error = await rolledBack((tx) => tx.insert(i18nPublishes).values(rows)).then(
      () => null,
      (reason: unknown) => reason as { cause?: { code?: string }; code?: string },
    );
    expect(error?.cause?.code ?? error?.code).toBe(code);
  });

  test('the same version is allowed for different locales', async () => {
    await rolledBack(async (tx) => {
      await tx.insert(i18nPublishes).values([publish('en', 900_007), publish('pcm', 900_007)]);
      const rows = await tx
        .select({ locale: i18nPublishes.locale })
        .from(i18nPublishes)
        .where(and(eq(i18nPublishes.version, 900_007)));
      expect(rows.map((row) => row.locale).sort()).toEqual(['en', 'pcm']);
    });
  });

  test('i18n.publish is in the job catalogue, started by a publish, never on demand', async () => {
    const [job] = await sql<
      { schedule: string; module: string; run_now_allowed: boolean; is_destructive: boolean }[]
    >`SELECT schedule, module, run_now_allowed, is_destructive FROM worker_jobs WHERE name = 'i18n.publish'`;
    expect(job).toEqual({
      schedule: 'on publish',
      module: 'A25',
      run_now_allowed: false,
      is_destructive: false,
    });
  });

  test('the job name check allows digits and still refuses a malformed name', async () => {
    const tries = async (name: string) =>
      sql
        .begin(async (tx) => {
          await tx`INSERT INTO worker_jobs (name, schedule, description) VALUES (${name}, 'never', 'test')`;
          throw new Error('rollback');
        })
        .catch((error: unknown) => (error as { code?: string }).code ?? 'inserted');
    expect(await tries('test2.job9')).toBe('inserted');
    for (const name of ['nodot', 'Upper.case', 'trailing.', '.leading', 'has space.x']) {
      expect(await tries(name)).toBe('23514');
    }
  });

  // Other suites add test countries and languages to the same database while this one runs
  // (platform-admin, catalogues), with no English name. The checks leave out the reserved test
  // codes, as seeds.test.ts does, and run here with one of each present, so they cannot pass only
  // because no other suite was running (P-0308).
  const testCountryKeys = TEST_COUNTRY_CODES.map((code) => `country.${code.toLowerCase()}`);
  class Rollback extends Error {}
  const withTestRows = async (run: (tx: postgres.TransactionSql) => Promise<void>) => {
    await sql
      .begin(async (tx) => {
        await tx`INSERT INTO countries (iso2, name_key, dial_code)
                 VALUES ('QZ', 'country.qz', ${TEST_DIAL_CODE}) ON CONFLICT DO NOTHING`;
        await tx`INSERT INTO languages (code, name_key, native_name)
                 VALUES ('qtz', 'language.p0308', 'Synthetic') ON CONFLICT DO NOTHING`;
        await tx`INSERT INTO i18n_strings (key, locale, value, status)
                 VALUES ('country.qz', 'fr', 'Pays test', 'published') ON CONFLICT DO NOTHING`;
        await run(tx);
        throw new Rollback();
      })
      .catch((error: unknown) => {
        if (!(error instanceof Rollback)) throw error;
      });
  };

  test('every seeded language and country name has a published English row, and only English', async () => {
    await withTestRows(async (tx) => {
      const missing = await tx<{ key: string }[]>`
        SELECT key FROM (
          SELECT name_key AS key FROM languages WHERE NOT (code ~ ${TEST_LANGUAGE_CODE.source})
          UNION
          SELECT name_key FROM countries WHERE NOT (iso2::text = ANY(${[...TEST_COUNTRY_CODES]}))
        ) k
        WHERE NOT EXISTS (
          SELECT 1 FROM i18n_strings s WHERE s.key = k.key AND s.locale = 'en' AND s.status = 'published'
        )`;
      expect(missing.map((row) => row.key)).toEqual([]);
      const other = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM i18n_strings
        WHERE (key LIKE 'lang.%' OR key LIKE 'country.%') AND locale <> 'en'
          AND NOT (key = ANY(${testCountryKeys}))`;
      expect(other[0]?.n).toBe(0);
    });
    const names = await sql<{ key: string; value: string }[]>`
      SELECT key, value FROM i18n_strings
      WHERE locale = 'en' AND key IN ('lang.pcm', 'lang.fr', 'lang.ijo', 'country.ng', 'country.ci')
      ORDER BY key`;
    // English names from CLDR; the native name where CLDR has none (Ijaw).
    expect([...names]).toEqual([
      { key: 'country.ci', value: 'Côte d’Ivoire' },
      { key: 'country.ng', value: 'Nigeria' },
      { key: 'lang.fr', value: 'French' },
      { key: 'lang.ijo', value: 'Ijaw' },
      { key: 'lang.pcm', value: 'Nigerian Pidgin' },
    ]);
  });
});
