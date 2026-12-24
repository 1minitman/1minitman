import { ConfigBootstrapSchema } from '@1minitman/contracts';
import { createDatabase } from '@1minitman/db';
import { TEST_STORE_URL_PREFIX } from '@1minitman/db/test-support';
import { appVersions, maintenanceWindows } from '@1minitman/db/schema';
import { afterAll, describe, expect, test } from 'bun:test';
import { inArray, sql } from 'drizzle-orm';
import {
  createConfigBootstrapModule,
  createPostgresBootstrapSource,
  createReadOnlyGateModule,
} from './index';
import { createLogger } from '../../platform/logger';

// Integration: `GET /v1/config`'s reads on the member login (MOD-02-API-02). Needs the local
// PostgreSQL (`pnpm services:up`, `pnpm db:migrate`). The rows it adds are dated in the year
// 2998, so no real read ever sees them, and are deleted afterwards.
const databaseUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const ready = Boolean(databaseUrl && adminUrl);
// In CI a missing service must fail the run, never skip it (GAP-STD01-09).
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) {
  throw new Error('Config bootstrap tests need DATABASE_URL and ADMIN_DATABASE_URL in CI');
}

const database = ready
  ? createDatabase({ url: databaseUrl!, surface: 'member', appEnv: 'local', max: 2 })
  : null;
const admin = ready
  ? createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 1 })
  : null;
const versionIds: string[] = [];
const windowIds: string[] = [];
const at = (text: string) => new Date(`2998-${text}Z`);

afterAll(async () => {
  if (admin && versionIds.length > 0) {
    await admin.db.delete(appVersions).where(inArray(appVersions.id, versionIds));
  }
  if (admin && windowIds.length > 0) {
    await admin.db.delete(maintenanceWindows).where(inArray(maintenanceWindows.id, windowIds));
  }
  await database?.close();
  await admin?.close();
});

describe.skipIf(!ready)('the config bootstrap reads on PostgreSQL', () => {
  test('the app_versions row in effect: newest effective_at at or before now, per platform', async () => {
    const base = {
      minSupported: '1.0.0',
      storeUrl: `${TEST_STORE_URL_PREFIX}app`,
    };
    const rows = await admin!.db
      .insert(appVersions)
      .values([
        { ...base, platform: 'ios', latest: '9.0.0', effectiveAt: at('01-01T00:00:00') },
        {
          ...base,
          platform: 'ios',
          latest: '9.1.0',
          effectiveAt: at('02-01T00:00:00'),
          downloadMb: '84.5',
          minOsVersion: '16.0',
        },
        { ...base, platform: 'ios', latest: '9.2.0', effectiveAt: at('03-01T00:00:00') },
        { ...base, platform: 'android', latest: '8.0.0', effectiveAt: at('02-15T00:00:00') },
      ])
      .returning({ id: appVersions.id });
    versionIds.push(...rows.map((row) => row.id));

    const source = createPostgresBootstrapSource(database!);
    const ios = await source.currentAppVersion('ios', at('02-20T00:00:00'));
    expect(ios).toEqual({
      minSupported: '1.0.0',
      latest: '9.1.0',
      storeUrl: `${TEST_STORE_URL_PREFIX}app`,
      downloadMb: 84.5,
      minOsVersion: '16.0',
      releaseNotesKey: null,
      runtimeVersion: null,
    });
    expect((await source.currentAppVersion('android', at('02-20T00:00:00')))?.latest).toBe('8.0.0');
    expect((await source.currentAppVersion('ios', at('01-15T00:00:00')))?.downloadMb).toBeNull();
  });

  test('maintenance windows that may be active: started, not ended, not cancelled', async () => {
    const rows = await admin!.db
      .insert(maintenanceWindows)
      .values([
        {
          startsAt: at('05-01T10:00:00'),
          endsAt: at('05-01T12:00:00'),
          messageKey: 'test.boot_open',
        },
        { startsAt: at('05-01T10:00:00'), messageKey: 'test.boot_no_end', platforms: ['ios'] },
        {
          startsAt: at('05-01T10:00:00'),
          endsAt: at('05-01T10:30:00'),
          messageKey: 'test.boot_ended',
        },
        { startsAt: at('05-01T11:30:00'), messageKey: 'test.boot_later' },
        {
          startsAt: at('05-01T10:00:00'),
          messageKey: 'test.boot_cancelled',
          cancelledAt: at('05-01T10:05:00'),
        },
      ])
      .returning({ id: maintenanceWindows.id });
    windowIds.push(...rows.map((row) => row.id));

    const windows = await createPostgresBootstrapSource(database!).maintenanceWindows(
      at('05-01T11:00:00'),
    );
    const ours = windows.filter((window) => window.messageKey.startsWith('test.boot_'));
    expect(ours.map((window) => window.messageKey).sort()).toEqual([
      'test.boot_no_end',
      'test.boot_open',
    ]);
    expect(ours.find((window) => window.messageKey === 'test.boot_no_end')?.platforms).toEqual([
      'ios',
    ]);
  });

  test('the seeded catalogues: app languages, countries and contacts', async () => {
    const source = createPostgresBootstrapSource(database!);
    const languages = await source.appLanguages();
    expect(languages.map((language) => language.code)).toContain('en');
    expect(languages.every((language) => language.nativeName.length > 0)).toBe(true);
    const countries = await source.countries();
    expect(countries.find((country) => country.iso2 === 'NG')?.dialCode).toBe('+234');
    expect(countries.map((country) => country.iso2)).toEqual(
      [...countries.map((country) => country.iso2)].sort(),
    );
    const contacts = await source.contacts();
    expect(Object.values(contacts).every((value) => typeof value === 'string')).toBe(true);
    expect(Object.keys(contacts)).toContain('help');
  });

  test('MOD-13 rule 21 (P-0851): each country’s emergency number on the member login: none, recorded but not confirmed, confirmed', async () => {
    // Codes QM–QP are user-assigned (never a real country), so no seeded row is touched.
    const run = crypto.randomUUID().slice(0, 8);
    const [staff] = (await admin!.db.execute(sql`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash, password_set_at)
      VALUES (${`p0851.${run}@1minit.com`}, 'Synthetic Market Admin', 'p0851', 'active',
              'synthetic-not-a-real-hash', now())
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    try {
      await admin!.db.execute(sql`
        INSERT INTO countries (iso2, name_key, dial_code, emergency_number,
                               emergency_number_verified_by, emergency_number_verified_at,
                               allows_international, is_launch_market, default_market_status)
        VALUES ('QM', 'country.qm', '+990', NULL, NULL, NULL, true, false, 'waitlist'),
               ('QN', 'country.qn', '+991', '199', NULL, NULL, false, false, NULL),
               ('QP', 'country.qp', '+992', '112', ${staff!.id}::uuid, now(), true, true, 'beta')`);
      const rows = (await createPostgresBootstrapSource(database!).countries()).filter((c) =>
        ['QM', 'QN', 'QP'].includes(c.iso2),
      );
      expect(rows.map((c) => [c.iso2, c.emergencyNumber, c.emergencyNumberVerified])).toEqual([
        ['QM', null, false],
        ['QN', '199', false],
        ['QP', '112', true],
      ]);
      // P-0916 (TRX-691): the market columns as stored.
      expect(
        rows.map((c) => [c.iso2, c.allowsInternational, c.isLaunchMarket, c.defaultMarketStatus]),
      ).toEqual([
        ['QM', true, false, 'waitlist'],
        ['QN', false, false, null],
        ['QP', true, true, 'beta'],
      ]);
    } finally {
      await admin!.db.execute(sql`DELETE FROM countries WHERE iso2 IN ('QM', 'QN', 'QP')`);
      await admin!.db.execute(sql`DELETE FROM admin_users WHERE id = ${staff!.id}::uuid`);
    }
  });

  test('the module on the member login: catalogue versions default to 0', async () => {
    const reader = createConfigBootstrapModule({
      database: database!,
      config: {
        remoteConfig: {
          get: () => Promise.resolve(null as never),
          getOr: (_key, fallback) => Promise.resolve(fallback),
          publicValues: () => Promise.resolve({}),
        },
        flags: { evaluate: () => Promise.resolve({}), isOn: () => Promise.resolve(false) },
      },
    });
    const body = await reader({ platform: 'web', version: '1.0.0' });
    expect(body.i18n).toEqual({ en: 0, pcm: 0, fr: 0 });
    expect(body.locales.map((locale) => locale.code)).toEqual(['en']);
    expect(body.countries.length).toBeGreaterThan(0);
    // The answer is the contract's, and phone sign-in is not offered unless the module says so
    // (TRX-194, GAP-MOD03-99).
    expect(ConfigBootstrapSchema.parse(body)).toEqual(body);
    expect(body.sign_in).toEqual({ phone: false });
    const offering = createConfigBootstrapModule({
      database: database!,
      config: {
        remoteConfig: {
          get: () => Promise.resolve(null as never),
          getOr: (_key, fallback) => Promise.resolve(fallback),
          publicValues: () => Promise.resolve({}),
        },
        flags: { evaluate: () => Promise.resolve({}), isOn: () => Promise.resolve(false) },
      },
      signInMethods: () => ({ phone: true }),
    });
    expect((await offering({ platform: 'ios', version: '1.0.0' })).sign_in).toEqual({
      phone: true,
    });
  });

  test('the read-only gate on the member login (rule 12)', async () => {
    // An Android-only read-only window for this test alone; it is deleted in afterAll.
    const now = Date.now();
    const [row] = await admin!.db
      .insert(maintenanceWindows)
      .values({
        startsAt: new Date(now - 60_000),
        endsAt: new Date(now + 600_000),
        platforms: ['android'],
        readOnly: true,
        messageKey: 'test.boot_read_only',
      })
      .returning({ id: maintenanceWindows.id });
    windowIds.push(row!.id);
    const gate = createReadOnlyGateModule({ database: database!, logger: createLogger('error') });
    const android = await gate('android');
    expect(android.readOnly).toBe(true);
    expect(android.readOnly && android.retryAfterSeconds).toBeGreaterThan(590);
    expect(await gate('ios')).toEqual({ readOnly: false });
  });
});
