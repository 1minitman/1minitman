import { memberStatusRoute } from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { MemberStatusService } from '../application/status';

// `PUT /v1/me/status` (D2; MOD-07-API-07, P-0433; rule 24).

export interface StatusRoutesDeps {
  guards: MemberGuards;
  /** Absent (documents, tests of other modules): the route answers 503. */
  status?: MemberStatusService;
}

export const mountStatusRoutes = (router: Router, deps: StatusRoutesDeps): Router => {
  router.on('PUT', '/me/status', deps.guards.requireMember());
  router.openapi(memberStatusRoute, async (c) => {
    if (!deps.status) throw new ProblemError('dependency_unavailable');
    return c.json(
      (await deps.status.set(currentMember(c).memberId, c.req.valid('json'))) as never,
      200,
    );
  });
  return router;
};
