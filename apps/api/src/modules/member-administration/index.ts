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

// MOD-05-API-04: non-sanction member actions (rectify, nickname reset, content clear, hide,
// sessions revoke, comp grant, credit).
export {
  createMemberActions,
  type MemberActionDeps,
  type MemberActions,
} from './application/member-actions';
export type {
  BillingPort,
  MemberActionStore,
  MemberScope,
  SessionDenyList,
} from './application/member-actions-ports';
export {
  postgresMemberActionStore,
  type MemberActionStoreDeps,
} from './infrastructure/member-actions-store';
export { noopBillingPort } from './infrastructure/billing-port';
export { postgresMemberScope } from './infrastructure/action-scope';
export { mountMemberActionRoutes, type MemberActionRoutesDeps } from './http/member-action-routes';
// MOD-05-API-05: restrict, suspend and lift; the guard's restriction reader; the billing port.
export { createSanctions, type Sanctions, type SanctionsDeps } from './application/sanctions';
export type { MemberSessionRevoker, SanctionActor } from './application/sanction-ports';
export {
  DEFAULT_SANCTION_DURATIONS,
  parseSanctionDurations,
  recomputedStatus,
} from './domain/sanctions';
export {
  liveKinds,
  postgresSanctionStore,
  settleAccountStatus,
  unhideProfile,
  type SanctionStore,
} from './infrastructure/sanction-store';
export { postgresRestrictionReader } from './infrastructure/restriction-reader';
export { mountSanctionRoutes, type SanctionRoutesDeps } from './http/sanction-routes';

// MOD-05-API-06: ban, unban and duplicate resolution through approvals.
export {
  memberBanExecutor,
  memberDuplicateExecutor,
  memberUnbanExecutor,
  registerMemberAdminExecutors,
  type BanExecutorDeps,
} from './infrastructure/ban-executors';
export { mountBanRoutes, type BanRoutesDeps } from './http/ban-routes';
