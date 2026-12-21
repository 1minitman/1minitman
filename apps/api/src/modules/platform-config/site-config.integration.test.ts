import { createDatabase } from '@1minitman/db';
import { maintenanceWindows } from '@1minitman/db/schema';
import { afterAll, describe, expect, test } from 'bun:test';
import { like } from 'drizzle-orm';
import { createPostgresSiteConfigSource } from './index';

// Integration: the website config's reads on the local PostgreSQL (`pnpm services:up`,
// `pnpm db:migrate`). The windows it adds carry a status URL with this run's id and are deleted
// afterwards; the seeded settings and languages are only read.
const databaseUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const ready = Boolean(databaseUrl && adminUrl);
// In CI a missing service must fail the run, never skip it (GAP-STD01-09).
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) {
  throw new Error('Site-config tests need DATABASE_URL and ADMIN_DATABASE_URL in CI');
}

const database = ready
  ? createDatabase({ url: databaseUrl!, surface: 'member', appEnv: 'local', max: 2 })
  : null;
const admin = ready
  ? createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 1 })
  : null;
const run = crypto.randomUUID().slice(0, 8);
const marker = (name: string) => `https://status.example/${run}/${name}`;
const HOUR = 3_600_000;

afterAll(async () => {
  await admin?.db
    .delete(maintenanceWindows)
    .where(like(maintenanceWindows.statusPageUrl, `https://status.example/${run}/%`));
  await database?.close();
  await admin?.close();
});

describe.skipIf(!ready)('the website config on PostgreSQL', () => {
  test('the seeded settings are read by key; an unknown key is absent', async () => {
    const source = createPostgresSiteConfigSource(database!);
    const settings = await source.loadSiteSettings([
      'banner',
      'maintenance',
      'app',
      'locales',
      'contacts',
    ]);
    expect(settings.get('banner')).toMatchObject({ enabled: false });
    expect(settings.get('maintenance')).toMatchObject({
      enabled: false,
      exempt_forms: ['safety_report', 'consent_receipts'],
    });
    expect(settings.get('locales')).toEqual(['en', 'pcm', 'fr']);
    expect(settings.get('app')).toMatchObject({ countries_available: ['NG'] });
    expect(Object.keys(settings.get('contacts') as object)).toContain('help');
    expect((await source.loadSiteSettings([])).size).toBe(0);
  });

  test('the languages: en, pcm and fr are the app locales, with their native names', async () => {
    const rows = await createPostgresSiteConfigSource(database!).loadLanguages();
    const appLocales = rows
      .filter((row) => row.isAppLocale)
      .map((row) => [row.code, row.nativeName])
      .sort();
    expect(appLocales).toEqual([
      ['en', 'English'],
      ['fr', 'Français'],
      ['pcm', 'Naijá'],
    ]);
  });

  test('only an active maintenance window for web counts (plan §4.3 rule 11)', async () => {
    const now = new Date();
    const at = (offset: number) => new Date(now.getTime() + offset);
    const base = { messageKey: 'test.site_maint', startsAt: at(-HOUR) };
    await admin!.db.insert(maintenanceWindows).values([
      { ...base, endsAt: at(HOUR), statusPageUrl: marker('active-web') },
      { ...base, endsAt: null, platforms: ['web', 'ios'], statusPageUrl: marker('open-ended') },
      { ...base, kind: 'required_update', statusPageUrl: marker('update-kind') },
      { ...base, platforms: ['ios', 'android'], statusPageUrl: marker('apps-only') },
      { ...base, cancelledAt: at(-60_000), statusPageUrl: marker('cancelled') },
      { ...base, startsAt: at(HOUR), statusPageUrl: marker('not-started') },
      { ...base, startsAt: at(-2 * HOUR), endsAt: at(-HOUR), statusPageUrl: marker('ended') },
    ]);
    const windows = await createPostgresSiteConfigSource(database!).loadActiveWebMaintenance(now);
    const mine = windows
      .filter((window) => window.statusPageUrl?.includes(`/${run}/`))
      .map((window) => window.statusPageUrl!.split('/').at(-1))
      .sort();
    expect(mine).toEqual(['active-web', 'open-ended']);
    const ends = windows.find((window) => window.statusPageUrl === marker('active-web'))?.endsAt;
    expect(ends).toBeInstanceOf(Date);
  });
});
