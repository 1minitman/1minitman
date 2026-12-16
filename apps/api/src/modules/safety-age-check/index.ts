// MOD-09 member age check. Each task adds its own block of exports.

// MOD-09-API-05 (P-0502, TRX-291): the member sends their ID for an open age check.
export type { AgeCheckState, AgeCheckSubmitter } from './application/ports';
export { postgresAgeCheckSubmitter } from './infrastructure/age-check-submitter';
export {
  mountAgeCheckSubmitRoutes,
  type AgeCheckSubmitRoutesDeps,
} from './http/age-check-submit-routes';
