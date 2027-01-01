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
} from '@1minitman/db';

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
// MOD-04-API-04: the member's media (upload URL, complete, order, main, delete, restore, review).
export {
  createMediaService,
  pendingRowMediaQueue,
  type MediaService,
  type MediaServiceDeps,
} from './application/media';
export type { MediaJobQueue, MediaStore, MediaTx } from './application/ports';
export { mediaTx, postgresMediaStore } from './infrastructure/media-store';
export { mountMediaRoutes, type MediaRoutesDeps } from './http/media-routes';

// MOD-04-API-followup-variant-url-signer (P-0407, TRX-219): signed GETs of processed renditions.
export {
  ADMIN_URL_MAX_SECONDS,
  BLURRED_RENDITIONS,
  createVariantSigner,
  urlSeconds,
  VARIANT_URL_SETTINGS,
  variantKeyOf,
  type SignedVariant,
  type VariantSigner,
} from './infrastructure/variant-signer';
// P-0760 (TRX-537): console links to processed evidence, signed in `originals`.
export {
  isSignableEvidence,
  signEvidenceOriginal,
  type EvidenceAsset,
  type SignedEvidence,
} from './infrastructure/evidence-signer';

// P-0759 (TRX-536): the upload limits and file signatures privacy evidence is checked against.
export {
  hasSignature,
  limitsOfKind,
  matchesSignature,
  parseUploadLimits,
  pdfEvidenceRefused,
  urlTtlSeconds,
} from './domain/media';
