import type { Database } from '@1minitman/db';
import { createTranslations, type Translations } from './application/translations';
import { createTranslationsRepository } from './infrastructure/translations-repository';
import type { SnapshotStore } from './application/translations';

// Translations (MOD-02-API-08, [ADM A25]; TRX-036, TRX-082, TRX-129): the A25 catalogue API and
// the published catalogue that clients overlay on the bundled `packages/i18n`.

export const createTranslationsModule = (deps: {
  adminDatabase: Database;
  memberDatabase: Database;
  snapshots: SnapshotStore;
}): Translations =>
  createTranslations({
    repository: createTranslationsRepository({
      admin: deps.adminDatabase,
      member: deps.memberDatabase,
    }),
    snapshots: deps.snapshots,
  });

export { createTranslations, CATALOGUE_CACHE_MS, LOCALES } from './application/translations';
export type {
  Locale,
  ServedCatalogue,
  SnapshotStore,
  StringRow,
  Translations,
  TranslationsRepository,
} from './application/translations';
export { createTranslationsRepository } from './infrastructure/translations-repository';
export {
  createDirectorySnapshotStore,
  createMemorySnapshotStore,
} from './infrastructure/snapshot-store';
export { createR2SnapshotStore, snapshotStoreFromEnv } from './infrastructure/r2-snapshot-store';
export { bundleText, importPlan, mergeBundle } from './domain/bundle';
// The ICU syntax check, for MOD-11's template preview (MOD-11-API-04b).
export { icuProblem } from './domain/messages';
export type { Strings } from './domain/catalogue';
// The conditional-GET check, shared with MOD-10's plans read (P-0506).
export { matchesIfNoneMatch } from './domain/catalogue';
export {
  mountCatalogueRoute,
  mountTranslationAdminRoutes,
  unwiredTranslations,
} from './http/routes';
