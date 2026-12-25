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
// MOD-16-API-05a (TRX-480): A36 legal holds, placed and released through the approval engine.
export type { AdminLegalHoldReads } from './application/ports';
export {
  createAdminLegalHoldReads,
  LEGAL_HOLD_PLACE_ACTION,
  LEGAL_HOLD_RELEASE_ACTION,
  registerLegalHoldExecutors,
} from './infrastructure/legal-holds';
export {
  mountAdminLegalHoldRoutes,
  type AdminLegalHoldRoutesDeps,
} from './http/admin-legal-hold-routes';
// P-0757 (TRX-534, rule 28): birth-date rectification through approval.
export {
  BIRTH_DATE_RECTIFY_ACTION,
  createBirthDateRectifyExecutor,
  RECTIFY_PERMISSION,
  registerBirthDateRectifyExecutor,
  type BirthDateRectifyChange,
} from './infrastructure/birth-date-rectify-executor';
// MOD-16-API-05b (TRX-481): the A36 privacy request register.
export type { AdminPrivacyRequestStore } from './application/ports';
export { createAdminPrivacyRequestStore } from './infrastructure/admin-privacy-request-store';
export {
  mountAdminPrivacyRequestRoutes,
  PRIVACY_EVIDENCE_SETTING,
  type AdminPrivacyRequestRoutesDeps,
} from './http/admin-privacy-request-routes';
// MOD-16-API-05c (TRX-482): A36 Retention (the registry, runs and checks) and Biometrics (counts).
export {
  createAdminRetentionReads,
  type AdminRetentionReads,
} from './infrastructure/admin-retention-store';
export {
  mountAdminRetentionRoutes,
  type AdminRetentionRoutesDeps,
} from './http/admin-retention-routes';
// MOD-16-API-03 (TRX-411): the member data export (`/v1/me/export`, its download link) and A36
// Exports. Building, sending and purging the file is `export.build` / `exports.purge` (MOD-16-WRK-01).
export {
  createMemberExports,
  type MemberExports,
  type MemberExportsDeps,
  type MemberExportSigner,
} from './application/member-exports';
export type { AdminExportStore, MemberExportStore } from './application/ports';
export { postgresMemberExportStore } from './infrastructure/member-export-store';
export { createAdminExportStore } from './infrastructure/admin-export-store';
export { mountMemberExportRoutes, type MemberExportRoutesDeps } from './http/member-export-routes';
// P-0802 (TRX-577, GAP-MOD16-63): the member's own privacy requests.
export {
  postgresMemberPrivacyRequests,
  privacyRequestRefusal,
  type MemberPrivacyRequests,
} from './infrastructure/member-privacy-request-store';
export {
  mountMemberPrivacyRequestRoutes,
  PRIVACY_REQUEST_RATE_POLICY,
  type MemberPrivacyRequestRoutesDeps,
} from './http/member-privacy-request-routes';
export { mountAdminExportRoutes, type AdminExportRoutesDeps } from './http/admin-export-routes';
// MOD-16-API-06 (P-0706): consent receipts (W03) and their admin list.
export {
  createAdminConsentReceiptReads,
  createConsentReceiptStore,
  honouredChoices,
  type AdminConsentReceiptReads,
  type ConsentReceiptStore,
} from './infrastructure/consent-receipt-store';
export {
  CONSENT_RECEIPTS_FORM,
  mountAdminConsentReceiptRoutes,
  mountConsentReceiptRoutes,
} from './http/consent-receipt-routes';
// P-0759 (TRX-536): privacy request evidence (upload, complete, list, audited view).
export {
  createPrivacyEvidenceService,
  EVIDENCE_UPLOAD_ACTION,
  EVIDENCE_VIEW_ACTION,
  type PrivacyEvidenceService,
} from './infrastructure/privacy-evidence-store';
export {
  mountAdminPrivacyEvidenceRoutes,
  type AdminPrivacyEvidenceRoutesDeps,
} from './http/admin-privacy-evidence-routes';
