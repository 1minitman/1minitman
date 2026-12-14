// MOD-05 member administration. Each task adds its own block of exports.

// MOD-05-API-07: the member's standing and appeals, and the account signal.
export {
  createStandingService,
  type AccountStanding,
  type StandingService,
  type StandingServiceDeps,
} from './application/standing';
export {
  createAppealService,
  type AppealService,
  type AppealServiceDeps,
} from './application/appeals';
export type { AccountSignal } from './application/account-signal';
export type { StandingStore, StandingTx } from './application/standing-ports';
export { postgresStandingStore, standingTx } from './infrastructure/standing-store';
export { createAccountSignal, type AccountSignalDeps } from './infrastructure/account-signal';
export {
  mountStandingRoutes,
  STANDING_STATUSES,
  type StandingRoutesDeps,
} from './http/member-standing-routes';
