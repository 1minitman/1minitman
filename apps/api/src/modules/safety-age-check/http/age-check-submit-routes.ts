import { ageCheckSubmitRoute } from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { AgeCheckSubmitter } from '../application/ports';

// `POST /v1/me/age-check` (MOD-09-API-05, P-0502; GAP-MOD09-02, TRX-037): the member sends their ID
// for an open age check. The member guard's default statuses (active, restricted).

export interface AgeCheckSubmitRoutesDeps {
  guards: MemberGuards;
  /** Absent (documents, tests of other modules): the route answers 503. */
  submitter?: AgeCheckSubmitter;
}

export const mountAgeCheckSubmitRoutes = (
  router: Router,
  deps: AgeCheckSubmitRoutesDeps,
): Router => {
  router.use('/me/age-check', deps.guards.requireMember());
  router.openapi(ageCheckSubmitRoute, async (c) => {
    if (!deps.submitter) throw new ProblemError('dependency_unavailable');
    const { media_id: mediaId } = c.req.valid('json');
    return c.json(await deps.submitter.submit(currentMember(c).memberId, mediaId), 200);
  });
  return router;
};
