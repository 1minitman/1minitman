import {
  BUILD_STATUS_EXTENSION,
  callAnswerRoute,
  callDeclineRoute,
  callEndRoute,
  callFeedbackRoute,
  callStartRoute,
  conversationMediaRoute,
  conversationPatchRoute,
  conversationReadRoute,
  conversationsListRoute,
  conversationsSearchRoute,
  conversationThreadRoute,
  directSpecCreateRoute,
  discoveryDeckRoute,
  introDecisionRoute,
  introSkipRoute,
  matchesListRoute,
  matchUnmatchRoute,
  messageDeleteRoute,
  messageReactionDeleteRoute,
  messageReactionSetRoute,
  messageSendRoute,
  requestAcceptRoute,
  requestDeclineRoute,
  requestsListRoute,
  likesFilterRoute,
  likesListRoute,
  likesSummaryRoute,
  matchViewRoute,
  memberStatusRoute,
  reactionCreateRoute,
  reactionRewindRoute,
  reactionUndoRoute,
  specHideRoute,
  specProfileRoute,
  specUnhideRoute,
  spotlightOptOutRoute,
  spotlightViewRoute,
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
  myBlockedRoute,
  myReportsRoute,
  myVerificationRoute,
  reportCreateRoute,
  withdrawFaceRoute,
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
  // MOD-07-API-02
  discoveryDeckRoute,
  // MOD-07-API-04
  reactionCreateRoute,
  reactionUndoRoute,
  reactionRewindRoute,
  // MOD-07-API-05
  specProfileRoute,
  specHideRoute,
  specUnhideRoute,
  // MOD-07-API-06
  likesListRoute,
  likesSummaryRoute,
  likesFilterRoute,
  matchViewRoute,
  // MOD-07-API-07
  memberStatusRoute,
  // MOD-07-API-08
  spotlightViewRoute,
  spotlightOptOutRoute,
  // MOD-08-API-02
  matchesListRoute,
  // MOD-08-API-04
  introDecisionRoute,
  introSkipRoute,
  // MOD-08-API-05
  conversationsListRoute,
  conversationsSearchRoute,
  conversationThreadRoute,
  conversationMediaRoute,
  // MOD-08-API-06
  messageSendRoute,
  // MOD-08-API-07
  conversationReadRoute,
  messageReactionSetRoute,
  messageReactionDeleteRoute,
  messageDeleteRoute,
  conversationPatchRoute,
  // MOD-08-API-08
  directSpecCreateRoute,
  requestsListRoute,
  requestAcceptRoute,
  requestDeclineRoute,
  // MOD-08-API-09
  matchUnmatchRoute,
  // MOD-08-API-11
  callStartRoute,
  callAnswerRoute,
  callDeclineRoute,
  callEndRoute,
  callFeedbackRoute,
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
