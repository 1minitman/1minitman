import {
  MEETUP_PUBLIC_ROUTES,
  MEETUP_MEMBER_ROUTES,
  venuesSearchRoute,
  meetupCancelRoute,
  meetupCheckinRoute,
  meetupCheckinSnoozeRoute,
  safetyHelpRoute,
  trustedContactAddRoute,
  trustedContactRemoveRoute,
  trustedContactsListRoute,
  meetupCreateRoute,
  meetupDetailRoute,
  meetupProposalRoute,
  meetupRsvpRoute,
  abuseRulePackRoute,
  ageCheckSubmitRoute,
  badgeFixRoute,
  badgeLivenessResultRoute,
  badgeLivenessSessionRoute,
  badgePhoneConfirmRoute,
  badgePhoneStartRoute,
  badgeStatusRoute,
  badgeSubmitRoute,
  blockCreateRoute,
  blockDeleteRoute,
  BUILD_STATUS_EXTENSION,
  callAnswerRoute,
  callDeclineRoute,
  callEndRoute,
  callFeedbackRoute,
  callStartRoute,
  conversationMediaRoute,
  conversationThreadRoute,
  discoveryDeckRoute,
  matchesListRoute,
  likesListRoute,
  matchViewRoute,
  memberStatusRoute,
  myBlockedRoute,
  myReportsRoute,
  reportCreateRoute,
  specProfileRoute,
  spotlightOptOutRoute,
  spotlightViewRoute,
} from '@1minitman/contracts/routes';
import type { Router } from '../platform/http/router';

// Member routes in the OpenAPI document whose handlers are not built yet (coordinator,
// 12 Dec 2026; MOD-06-API-01, P-0409; MOD-07-API-01, P-0425; MOD-08-API-01, P-0439). Each is registered for the
// document only, marked `x-1mm-status: not-built`, and has no handler, so it answers 404: no
// stub endpoint is live.
//
// A handler task that mounts one of these with `router.openapi(route, …)` deletes its entry here
// and from `docs-only.test.ts` in the same change. The test fails while a path is both listed
// and mounted, and while the list and the document disagree.

/** The routes registered docs-only, by the task that builds each handler. */
export const DOCS_ONLY_MEMBER_ROUTES = [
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
  // MOD-07-API-02
  discoveryDeckRoute,
  // MOD-07-API-05
  specProfileRoute,
  // MOD-07-API-06
  likesListRoute,
  matchViewRoute,
  // MOD-07-API-07
  memberStatusRoute,
  // MOD-07-API-08
  spotlightViewRoute,
  spotlightOptOutRoute,
  // MOD-08-API-02
  matchesListRoute,
  // MOD-08-API-04
  // MOD-08-API-05
  conversationThreadRoute,
  conversationMediaRoute,
  // MOD-08-API-06
  // MOD-08-API-07
  // MOD-08-API-09
  // MOD-08-API-11
  callStartRoute,
  callAnswerRoute,
  callDeclineRoute,
  callEndRoute,
  callFeedbackRoute,
  // MOD-13-API-06 and -07 (MOD-13-API-01, P-0548); MOD-13-API-05 mounted the trusted contacts; MOD-13-API-02 mounted the venue search,
  // MOD-13-API-03 the meet-up create, read, answer, proposal and cancel, MOD-13-API-04 the
  // check-in, snooze and help
  ...MEETUP_MEMBER_ROUTES.filter(
    (route) =>
      !(
        [
          venuesSearchRoute,
          meetupCreateRoute,
          meetupDetailRoute,
          meetupRsvpRoute,
          meetupProposalRoute,
          meetupCancelRoute,
          meetupCheckinRoute,
          meetupCheckinSnoozeRoute,
          safetyHelpRoute,
          trustedContactsListRoute,
          trustedContactAddRoute,
          trustedContactRemoveRoute,
        ] as readonly unknown[]
      ).includes(route),
  ),
] as const;

/** The public routes registered docs-only (`/public/v1`), by the task that builds each handler. */
// MOD-13-API-06 (P-0577) mounted LG5, the trusted contact's page (MEETUP_PUBLIC_ROUTES): nothing
// public is docs-only now; a public contract added before its handler goes here.
export const DOCS_ONLY_PUBLIC_ROUTES: readonly (typeof MEETUP_PUBLIC_ROUTES)[number][] = [];

/** Registers the docs-only public routes in `router`'s OpenAPI registry; mounts no handler. */
export const registerDocsOnlyPublicRoutes = (router: Router): Router => {
  for (const route of DOCS_ONLY_PUBLIC_ROUTES) {
    router.openAPIRegistry.registerPath({ ...route, [BUILD_STATUS_EXTENSION]: 'not-built' });
  }
  return router;
};

/** Registers the docs-only member routes in `router`'s OpenAPI registry; mounts no handler. */
export const registerDocsOnlyMemberRoutes = (router: Router): Router => {
  for (const route of DOCS_ONLY_MEMBER_ROUTES) {
    router.openAPIRegistry.registerPath({ ...route, [BUILD_STATUS_EXTENSION]: 'not-built' });
  }
  return router;
};
