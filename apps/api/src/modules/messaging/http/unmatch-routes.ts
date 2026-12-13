import { matchUnmatchRoute } from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { ConversationCloser } from '../application/close';

// `POST /v1/matches/{id}/unmatch` (MOD-08-API-09, P-0453; rule 19). Safe to repeat: a match that
// is no longer active is left as it is and answers 204 again, with no frame.

export interface UnmatchRoutesDeps {
  guards: MemberGuards;
  /** Absent (documents, tests of other modules): the route answers 503. */
  closer?: ConversationCloser;
}

export const mountUnmatchRoutes = (router: Router, deps: UnmatchRoutesDeps): Router => {
  router.on('POST', '/matches/:id/unmatch', deps.guards.requireMember());
  router.openapi(matchUnmatchRoute, async (c) => {
    if (!deps.closer) throw new ProblemError('dependency_unavailable');
    await deps.closer.unmatch(currentMember(c).memberId, c.req.valid('param').id);
    return c.body(null, 204);
  });
  return router;
};
