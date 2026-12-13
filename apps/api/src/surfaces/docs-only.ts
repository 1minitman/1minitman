import {
  abuseRulePackRoute,
  ageCheckSubmitRoute,
  badgeFixRoute,
  badgeLivenessResultRoute,
  badgeLivenessSessionRoute,
  badgeOverviewRoute,
  badgePhoneConfirmRoute,
  badgePhoneStartRoute,
  badgeStatusRoute,
  badgeSubmitRoute,
  blockCreateRoute,
  blockDeleteRoute,
  BUILD_STATUS_EXTENSION,
  myBlockedRoute,
  myReportsRoute,
  myVerificationRoute,
  reportCreateRoute,
  vibeSuggestionsRoute,
  vibesPutRoute,
  withdrawFaceRoute,
} from '@1minitman/contracts/routes';
import type { Router } from '../platform/http/router';

// Member routes in the OpenAPI document whose handlers are not built yet (coordinator,
// 12 Dec 2026; MOD-06-API-01, P-0409). Each is registered for the document only, marked
// `x-1mm-status: not-built`, and has no handler, so it answers 404: no stub endpoint is live.
//
// A handler task that mounts one of these with `router.openapi(route, …)` deletes its entry here
// and from `docs-only.test.ts` in the same change. The test fails while a path is both listed
// and mounted, and while the list and the document disagree.

/** The routes registered docs-only, by the task that builds each handler. */
export const DOCS_ONLY_MEMBER_ROUTES = [
  // MOD-06-API-02 (P-0410)
  badgeOverviewRoute,
  vibesPutRoute,
  vibeSuggestionsRoute,
  // MOD-06-API-03
  badgePhoneStartRoute,
  badgePhoneConfirmRoute,
  // MOD-06-API-04
  badgeLivenessSessionRoute,
  badgeLivenessResultRoute,
  // MOD-06-API-05
  badgeSubmitRoute,
  badgeStatusRoute,
  badgeFixRoute,
  // MOD-06-API-06
  myVerificationRoute,
  withdrawFaceRoute,
  // MOD-09-API-02 (the client rule pack, GAP-MOD09-12)
  abuseRulePackRoute,
  // MOD-09-API-03
  blockCreateRoute,
  blockDeleteRoute,
  myBlockedRoute,
  // MOD-09-API-04
  reportCreateRoute,
  myReportsRoute,
  // MOD-09-API-05 (the age-check upload, GAP-MOD09-02)
  ageCheckSubmitRoute,
] as const;

/** Registers the docs-only routes in `router`'s OpenAPI registry; mounts no handler. */
export const registerDocsOnlyMemberRoutes = (router: Router): Router => {
  for (const route of DOCS_ONLY_MEMBER_ROUTES) {
    router.openAPIRegistry.registerPath({ ...route, [BUILD_STATUS_EXTENSION]: 'not-built' });
  }
  return router;
};
