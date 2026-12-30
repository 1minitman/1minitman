// MOD-05-API-01: the PII masks, the reveal, `member.view` and the no-unmasked-PII check.
export {
  ageOn,
  identifierQuery,
  maskedMember,
  maskedQuery,
  maskEmailOf,
  maskIp,
  isContactShaped,
  maskName,
  maskPhoneOf,
  maskUserAgent,
  type IdentifierQuery,
  type MaskedMemberPii,
  type MemberPii,
} from './domain/masking';
export {
  createMemberReveals,
  MEMBER_PII_REVEAL_ACTION,
  PII_READ_PERMISSION,
  REVEAL_SECONDS_KEY,
  revealSeconds,
  SEEDED_REVEAL_SECONDS,
  type MemberReveals,
  type RevealStore,
} from './application/reveal';
export { createRevealStore } from './infrastructure/reveal-store';
// P-0757 (MOD-16 rule 28): the birth-date write, reached only through MOD-16's approved executor.
export { adultAtLock, lockBirthDate, rectifyBirthDate } from './infrastructure/birth-date';
export { memberInScope } from './infrastructure/member-scope';
export { MEMBER_VIEW_ACTION, recordMemberView } from './infrastructure/member-view';
export { mountMemberAdminRoutes, type MemberAdminRoutesDeps } from './http/member-admin-routes';
export { assertNoUnmaskedPii, findUnmaskedPii, type PiiSubject } from './testing/no-unmasked-pii';
// MOD-05-API-03a: Member 360 (header, overview, the first tabs) and the row-level reveal.
export {
  AUDITED_TABS,
  headerBanners,
  MEMBER_TAB_VIEW_ACTION,
  OVERVIEW_ITEMS_KEY,
  overviewItems,
  PLAN_ROWS,
  SEEDED_OVERVIEW_ITEMS,
  TAB_SOURCES,
  type Member360Part,
} from './domain/member-360';
export type { Member360Reads, RowRevealStore, RowReveals } from './application/member-360-ports';
export { createRowReveals } from './application/row-reveal';
export { createMember360Store, SECTION_SPECS } from './infrastructure/member-360-store';
export { createRowRevealStore } from './infrastructure/row-reveal-store';
export { mountMember360Routes, type Member360RoutesDeps } from './http/member-360-routes';
// MOD-05-API-03b (TRX-218): the remaining tabs' view rules, the reference catalogues and the
// denied-reveal audit.
export { MEMBER_PII_REVEAL_DENIED_ACTION, type RevealDeniedCause } from './application/reveal';
export {
  NARROW_VIEW,
  REFERENCE_CATALOGUES,
  TIMELINE_SKIPPED_ACTIONS,
  VIEW_FLAGS,
  VIEW_PERMISSIONS,
  type TabView,
} from './domain/member-360';
export { memberScope } from './infrastructure/member-scope';
export { recordRevealDenied } from './infrastructure/reveal-store';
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
export type {
  LegalPendingItem,
  LegalPendingPort,
  StandingStore,
  StandingTx,
} from './application/standing-ports';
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
// MOD-05-API-02: the member directory and "export selected" (P-0396; TRX-211, GAP-MOD05-08).
export { directoryScope, searchOf, type DirectoryFilters } from './domain/directory';
export {
  createMemberDirectory,
  DIRECTORY_PERMISSION,
  IDENTIFIER_SEARCH_ACTION,
  MEMBER_SEARCH_TYPE,
  memberExportScopeCheck,
  memberSearchProvider,
  type MemberDirectory,
} from './infrastructure/directory-store';
export {
  MEMBER_EXPORT_ACTION,
  MEMBER_EXPORT_MODULE,
  memberExportExecutor,
  registerMemberExportExecutors,
} from './infrastructure/member-export-executor';
export { mountMemberDirectoryRoutes, type DirectoryRoutesDeps } from './http/directory-routes';
// MOD-05-API-05: restrict, suspend and lift; the guard's restriction reader; the billing port.
export { createSanctions, type Sanctions, type SanctionsDeps } from './application/sanctions';
export type { MemberSessionRevoker, SanctionActor } from './application/sanction-ports';
export {
  DEFAULT_SANCTION_DURATIONS,
  parseSanctionDurations,
  recomputedStatus,
} from './domain/sanctions';
export {
  // P-0650 (TRX-431): the same writes in a MOD-09 case's or appeal's own transaction.
  createSanctionInTx,
  liftSanctionInTx,
  liveKinds,
  MINOR_CATEGORY,
  postgresSanctionStore,
  settleAccountStatus,
  unhideProfile,
  type SanctionInput,
  type SanctionLink,
  type SanctionStore,
} from './infrastructure/sanction-store';
export { postgresRestrictionReader } from './infrastructure/restriction-reader';
// P-0695 (GAP-MOD05-19): the A11 dialogs' options.
export {
  postgresSanctionOptions,
  SANCTION_PERMISSIONS,
  type SanctionOptions,
} from './infrastructure/sanction-options';
export { mountSanctionRoutes, type SanctionRoutesDeps } from './http/sanction-routes';

// MOD-05-API-06: ban, unban and duplicate resolution through approvals.
export {
  memberBanExecutor,
  memberDuplicateExecutor,
  memberUnbanExecutor,
  registerMemberAdminExecutors,
  type BanExecutorDeps,
  type CaseLinkPort,
} from './infrastructure/ban-executors';
export { mountBanRoutes, type BanRoutesDeps } from './http/ban-routes';
