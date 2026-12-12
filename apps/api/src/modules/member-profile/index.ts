// MOD-04 profile, media and prompts. Each task adds its own block of exports.

// MOD-04-API-01: the member's own profile (extended `GET /v1/me`, `PATCH /v1/me/profile`).
export {
  createProfileService,
  recomputeStrength,
  strengthPlanOf,
  type OwnProfile,
  type ProfileService,
  type ProfileServiceDeps,
} from './application/profile';
export type { ProfileStore, ProfileTx, StrengthPlan } from './application/ports';
export { postgresProfileStore, profileTx } from './infrastructure/profile-store';
export { recomputeProfileStrength } from './infrastructure/strength';
export { mountProfileRoutes, type ProfileRoutesDeps } from './http/profile-routes';
export {
  DEFAULT_STRENGTH_WEIGHTS,
  parseStrengthWeights,
  profileStrength,
  STRENGTH_ELEMENTS,
  type Strength,
  type StrengthInputs,
  type StrengthWeights,
} from './domain/strength';

// MOD-04-API-02: answers, partner preferences and the pool count (P-0385).
export {
  createPreferencesService,
  type DiscoveryCount,
  type OwnAnswers,
  type PreferencesService,
  type PreferencesServiceDeps,
} from './application/preferences';
export { mountPreferencesRoutes, type PreferencesRoutesDeps } from './http/preferences-routes';
export type { CountQuery, PreferencesStore, PreferencesTx } from './application/preferences-ports';
export { postgresPreferencesStore } from './infrastructure/preferences-store';
export { checkAnswers, type Catalogue, type CatalogueSet, type Writer } from './domain/options';
export {
  checkPreferences,
  DEFAULT_PREFERENCES,
  type PreferencesDocument,
} from './domain/preferences';
