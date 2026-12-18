// MOD-16 privacy (MOD-16-API-02; TRX-377): the consent ledger read side (`GET /v1/me/consents`,
// A36 Consents) and sensitive-data withdrawal (`PUT /v1/me/privacy/sensitive`). Recording a
// consent is MOD-03's `POST /v1/consents`; erasing the answers is `sensitive.erase` (MOD-16-WRK-02).
export {
  createMemberConsents,
  privacyVersionFrom,
  type MemberConsents,
  type MemberConsentsDeps,
} from './application/member-consents';
export type { AdminConsentReads, MemberConsentStore } from './application/ports';
export { postgresMemberConsentStore } from './infrastructure/member-consent-store';
export { createAdminConsentReads } from './infrastructure/admin-consent-store';
export {
  mountMemberConsentRoutes,
  type MemberConsentRoutesDeps,
} from './http/member-consent-routes';
export { mountAdminConsentRoutes, type AdminConsentRoutesDeps } from './http/admin-consent-routes';
// MOD-16-API-04 (TRX-407): member deletion and Keep, A36 Deletions and the erase-now executor.
// Erasure itself is `erasure.run` (MOD-16-WRK-02).
export {
  createMemberDeletion,
  type MemberDeletion,
  type MemberDeletionDeps,
} from './application/member-deletion';
export type {
  AdminDeletionReads,
  DeletionSessions,
  MemberDeletionStore,
} from './application/ports';
export {
  postgresMemberDeletionStore,
  type RevokeSessions,
} from './infrastructure/member-deletion-store';
export { createAdminDeletionReads } from './infrastructure/admin-deletion-store';
export {
  createEraseNowExecutor,
  ERASE_NOW_ACTION,
  registerPrivacyExecutors,
  type EraseNowSessions,
} from './infrastructure/erase-now-executor';
export {
  mountMemberDeletionRoutes,
  type MemberDeletionRoutesDeps,
} from './http/member-deletion-routes';
export {
  mountAdminDeletionRoutes,
  type AdminDeletionRoutesDeps,
} from './http/admin-deletion-routes';
