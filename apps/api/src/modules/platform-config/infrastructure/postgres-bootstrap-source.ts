import type { Database } from '@1minitman/db';
import {
  appVersions,
  countries,
  languages,
  maintenanceWindows,
  siteSettings,
} from '@1minitman/db/schema';
import { and, asc, desc, eq, gt, isNull, lte, or, sql } from 'drizzle-orm';
import type { BootstrapSource } from '../application/bootstrap';
import type { MaintenanceWindowRow } from '../domain/bootstrap';

// The bootstrap's reads on the member login (MOD-02-API-02). Every table here is small and
// read-only to members; the whole answer is edge-cached for 60 s.

export const createPostgresBootstrapSource = (database: Database): BootstrapSource => ({
  async currentAppVersion(platform, now) {
    const [row] = await database.db
      .select({
        minSupported: appVersions.minSupported,
        latest: appVersions.latest,
        storeUrl: appVersions.storeUrl,
        downloadMb: appVersions.downloadMb,
        minOsVersion: appVersions.minOsVersion,
        releaseNotesKey: appVersions.releaseNotesKey,
        runtimeVersion: appVersions.runtimeVersion,
      })
      .from(appVersions)
      .where(and(eq(appVersions.platform, platform), lte(appVersions.effectiveAt, now)))
      .orderBy(desc(appVersions.effectiveAt), desc(appVersions.id))
      .limit(1);
    if (!row) return null;
    return { ...row, downloadMb: row.downloadMb === null ? null : Number(row.downloadMb) };
  },

  async maintenanceWindows(now) {
    return (await database.db
      .select({
        kind: maintenanceWindows.kind,
        platforms: maintenanceWindows.platforms,
        startsAt: maintenanceWindows.startsAt,
        endsAt: maintenanceWindows.endsAt,
        cancelledAt: maintenanceWindows.cancelledAt,
        readOnly: maintenanceWindows.readOnly,
        messageKey: maintenanceWindows.messageKey,
        statusPageUrl: maintenanceWindows.statusPageUrl,
      })
      .from(maintenanceWindows)
      .where(
        and(
          isNull(maintenanceWindows.cancelledAt),
          lte(maintenanceWindows.startsAt, now),
          or(isNull(maintenanceWindows.endsAt), gt(maintenanceWindows.endsAt, now)),
        ),
      )) as MaintenanceWindowRow[];
  },

  appLanguages: () =>
    database.db
      .select({ code: languages.code, nativeName: languages.nativeName })
      .from(languages)
      .where(and(eq(languages.isAppLocale, true), eq(languages.isActive, true)))
      .orderBy(desc(languages.popularity), asc(languages.code)),

  countries: () =>
    database.db
      .select({
        iso2: countries.iso2,
        nameKey: countries.nameKey,
        dialCode: countries.dialCode,
        defaultLocale: countries.defaultLocale,
        // MOD-13 rule 21 (P-0851): the same columns A15's detail reads.
        emergencyNumber: countries.emergencyNumber,
        emergencyNumberVerified: sql<boolean>`${countries.emergencyNumberVerifiedAt} IS NOT NULL`,
        // P-0916 (TRX-691, GAP-MOD10-109): the market columns as stored.
        allowsInternational: countries.allowsInternational,
        isLaunchMarket: countries.isLaunchMarket,
        defaultMarketStatus: countries.defaultMarketStatus,
      })
      .from(countries)
      .orderBy(asc(countries.iso2)),

  async contacts() {
    const [row] = await database.db
      .select({ value: siteSettings.value })
      .from(siteSettings)
      .where(eq(siteSettings.key, 'contacts'))
      .limit(1);
    const value = row?.value;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(
      Object.entries(value).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    );
  },
});
