// MOD-05-API-01: the PII masks, the reveal, `member.view` and the no-unmasked-PII check.
export {
  ageOn,
  identifierQuery,
  maskedMember,
  maskedQuery,
  maskEmailOf,
  maskIp,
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
export { memberInScope } from './infrastructure/member-scope';
export { MEMBER_VIEW_ACTION, recordMemberView } from './infrastructure/member-view';
export { mountMemberAdminRoutes, type MemberAdminRoutesDeps } from './http/member-admin-routes';
export { assertNoUnmaskedPii, findUnmaskedPii, type PiiSubject } from './testing/no-unmasked-pii';

// MOD-05-API-02: the member directory and "export selected" (P-0396; TRX-211, GAP-MOD05-08).
export { directoryScope, searchOf, type DirectoryFilters } from './domain/directory';
export {
  createMemberDirectory,
  DIRECTORY_PERMISSION,
  IDENTIFIER_SEARCH_ACTION,
  type MemberDirectory,
} from './infrastructure/directory-store';
export {
  MEMBER_EXPORT_ACTION,
  memberExportExecutor,
  registerMemberExportExecutors,
} from './infrastructure/member-export-executor';
export { mountMemberDirectoryRoutes, type DirectoryRoutesDeps } from './http/directory-routes';
