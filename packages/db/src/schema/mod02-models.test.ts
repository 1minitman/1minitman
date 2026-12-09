import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { createDatabase, type Database } from '../client';
import { databaseReady } from '../test-env';
import { type Tx, withAdminTx } from '../transactions';
import {
  appVersions,
  cities,
  countries,
  featureFlagOverrides,
  i18nStrings,
  industries,
  languages,
  maintenanceWindows,
  messageEffects,
  options,
  optionSets,
  prompts,
  reportReasons,
  siteSettings,
  vendorHealthChecks,
  vendorSettings,
  vibeTags,
  workerJobs,
} from './index';

// MOD-02-DB-01: each MOD-02 model reads its table on PostgreSQL 16, and the tables with no seed are
// written and read back [1MM-STD-01 §3.3 Models]. The admin login is used with app.env = staging,
// where config writes need no approval [SQL]. Every written row is rolled back.
const url = process.env.ADMIN_DATABASE_URL;
const ready = databaseReady({ ADMIN_DATABASE_URL: url });

describe.skipIf(!ready)('MOD-02 Drizzle models on PostgreSQL', () => {
  let admin: Database;
  const suffix = crypto.randomUUID().slice(0, 8);

  /** Runs `fn` in an admin transaction, rolls it back and returns what `fn` returned. */
  class Rollback<T> extends Error {
    constructor(readonly value: T) {
      super('roll back the test rows');
    }
  }
  const rolledBack = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
    withAdminTx(admin, async (tx) => {
      throw new Rollback(await fn(tx));
    }).catch((e: unknown) => {
      if (e instanceof Rollback) return e.value as T;
      throw e;
    });

  beforeAll(() => {
    admin = createDatabase({
      url: url ?? '',
      surface: 'admin',
      appEnv: 'staging',
      max: 1,
      applicationName: 'db-tests',
    });
  });
  afterAll(() => admin.close());

  test('the seeded tables read through their models', async () => {
    const [ng] = await admin.db.select().from(countries).where(eq(countries.iso2, 'NG'));
    expect(ng).toMatchObject({
      nameKey: 'country.ng',
      dialCode: '+234',
      emergencyNumber: '112',
      isLaunchMarket: true,
      defaultLocale: 'en',
      defaultMarketStatus: 'beta',
    });
    expect(ng?.createdAt).toBeInstanceOf(Date);

    const [lagos] = await admin.db
      .select({ id: cities.id, country: cities.country, status: cities.marketStatus })
      .from(cities)
      .where(eq(cities.name, 'Lagos'));
    expect(lagos).toMatchObject({ country: 'NG', status: 'live' });
    expect(typeof lagos?.id).toBe('number');

    const [en] = await admin.db.select().from(languages).where(eq(languages.code, 'en'));
    expect(en).toMatchObject({ isAppLocale: true, isActive: true });
    expect(Array.isArray(en?.aliases)).toBe(true);

    const [set] = await admin.db.select().from(optionSets).limit(1);
    expect(typeof set?.multiSelect).toBe('boolean');
    const [option] = await admin.db
      .select()
      .from(options)
      .where(eq(options.setKey, set?.key ?? ''))
      .limit(1);
    expect(typeof option?.id).toBe('number');

    const [tag] = await admin.db.select().from(vibeTags).limit(1);
    expect(Array.isArray(tag?.aliases)).toBe(true);
    const [industry] = await admin.db.select().from(industries).limit(1);
    expect(typeof industry?.slug).toBe('string');
    const [prompt] = await admin.db.select().from(prompts).limit(1);
    expect(prompt?.createdAt).toBeInstanceOf(Date);
    const [effect] = await admin.db.select().from(messageEffects).limit(1);
    expect(['CLASSIC', 'SUPER']).toContain(effect?.minRole ?? '');
    const [reason] = await admin.db.select().from(reportReasons).where(eq(reportReasons.key, 'harass'));
    expect(reason).toMatchObject({ slaMinutes: 60, humanWithin1h: true });

    const [vendor] = await admin.db.select().from(vendorSettings).limit(1);
    expect(vendor?.settings).toBeInstanceOf(Object);
    const [job] = await admin.db.select().from(workerJobs).limit(1);
    expect(typeof job?.isDestructive).toBe('boolean');
    const [banner] = await admin.db.select().from(siteSettings).where(eq(siteSettings.key, 'banner'));
    expect(banner?.version).toBeGreaterThanOrEqual(1);
    expect(await admin.db.select().from(featureFlagOverrides).limit(1)).toBeInstanceOf(Array);
  });

  test('app_versions: insert, read back with defaults', async () => {
    const row = await rolledBack(async (tx) => {
      const [inserted] = await tx
        .insert(appVersions)
        .values({
          platform: 'ios',
          minSupported: '1.0.0',
          latest: '1.2.0',
          storeUrl: 'https://apps.example.test/1minitman',
          downloadMb: '84.5',
        })
        .returning();
      return inserted;
    });
    expect(row).toMatchObject({ platform: 'ios', latest: '1.2.0', downloadMb: '84.5' });
    expect(row?.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(row?.effectiveAt).toBeInstanceOf(Date);
  });

  test('maintenance_windows: insert, read back with defaults', async () => {
    const row = await rolledBack(async (tx) => {
      const [inserted] = await tx
        .insert(maintenanceWindows)
        .values({ startsAt: new Date(), messageKey: `maintenance.test_${suffix}` })
        .returning();
      return inserted;
    });
    expect(row).toMatchObject({ kind: 'maintenance', readOnly: false, cancelledAt: null });
    expect(row?.platforms).toEqual(['ios', 'android', 'web']);
  });

  test('i18n_strings: insert, read back with defaults', async () => {
    const key = `test.model_${suffix}`;
    const row = await rolledBack(async (tx) => {
      await tx.insert(i18nStrings).values({ key, locale: 'en', value: 'Hello', maxLength: 40 });
      const [read] = await tx.select().from(i18nStrings).where(eq(i18nStrings.key, key));
      return read;
    });
    expect(row).toMatchObject({ key, locale: 'en', status: 'draft', isIcu: true, maxLength: 40 });
  });

  test('vendor_health_checks: insert, read back with its identity id', async () => {
    const row = await rolledBack(async (tx) => {
      const [inserted] = await tx
        .insert(vendorHealthChecks)
        .values({ vendor: 'termii', ok: true, latencyMs: 120 })
        .returning();
      return inserted;
    });
    expect(row).toMatchObject({ vendor: 'termii', ok: true, latencyMs: 120, detail: null });
    expect(typeof row?.id).toBe('number');
  });

  test('cities: insert with a centroid, read it back with ST_X and ST_Y', async () => {
    const point = await rolledBack(async (tx) => {
      const [inserted] = await tx
        .insert(cities)
        .values({
          country: 'NG',
          name: `Test ${suffix}`,
          asciiName: `test ${suffix}`,
          centroid: { longitude: 3.4, latitude: 6.45 },
          timezone: 'Africa/Lagos',
        })
        .returning({ id: cities.id });
      const [read] = (await tx.execute(
        sql`SELECT ST_X(centroid::geometry) AS x, ST_Y(centroid::geometry) AS y
              FROM cities WHERE id = ${inserted?.id}`,
      )) as unknown as { x: number; y: number }[];
      return read;
    });
    expect(point).toEqual({ x: 3.4, y: 6.45 });
  });
});
