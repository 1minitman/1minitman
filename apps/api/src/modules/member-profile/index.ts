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
