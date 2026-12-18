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
