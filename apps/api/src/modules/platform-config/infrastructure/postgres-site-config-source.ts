import type { Database } from '@1minitman/db';
import { languages, maintenanceWindows, siteSettings } from '@1minitman/db/schema';
import { and, arrayContains, eq, gt, inArray, isNull, lte, or } from 'drizzle-orm';
import type { SiteConfigSource } from '../domain/ports';

/** Reads `site_settings`, `maintenance_windows` and `languages` [SQL]. */
export const createPostgresSiteConfigSource = (database: Database): SiteConfigSource => ({
  async loadSiteSettings(keys) {
    if (keys.length === 0) return new Map();
    const rows = await database.db
      .select({ key: siteSettings.key, value: siteSettings.value })
      .from(siteSettings)
      .where(inArray(siteSettings.key, [...keys] as (typeof siteSettings.key._.data)[]));
    return new Map(rows.map((row) => [row.key as string, row.value]));
  },
  async loadActiveWebMaintenance(now) {
    // Active (plan §4.3 rule 11): started, not ended, not cancelled, and `web` among the
    // platforms. Update kinds are for the apps; only `maintenance` pauses the website.
    return database.db
      .select({
        endsAt: maintenanceWindows.endsAt,
        statusPageUrl: maintenanceWindows.statusPageUrl,
      })
      .from(maintenanceWindows)
      .where(
        and(
          eq(maintenanceWindows.kind, 'maintenance'),
          arrayContains(maintenanceWindows.platforms, ['web']),
          lte(maintenanceWindows.startsAt, now),
          or(isNull(maintenanceWindows.endsAt), gt(maintenanceWindows.endsAt, now)),
          isNull(maintenanceWindows.cancelledAt),
        ),
      );
  },
  async loadLanguages() {
    return database.db
      .select({
        code: languages.code,
        nativeName: languages.nativeName,
        isAppLocale: languages.isAppLocale,
        isActive: languages.isActive,
        popularity: languages.popularity,
      })
      .from(languages);
  },
});
