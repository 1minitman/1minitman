import {
  internationalPutRoute,
  lapseChoicesPutRoute,
  safetyBriefingAckRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { MemberPlanChoices } from '../application/member-plan-choices';

// MOD-10-API-07 (P-0514, TRX-301): BL6, GD2 and GD3 for the member. The member guard's default
// statuses (active, restricted).

export interface MemberPlanChoicesRoutesDeps {
  guards: MemberGuards;
  /** Absent (documents, tests of other modules): the routes answer 503. */
  choices?: MemberPlanChoices;
}

export const mountMemberPlanChoicesRoutes = (
  router: Router,
  deps: MemberPlanChoicesRoutesDeps,
): Router => {
  const service = () => {
    if (!deps.choices) throw new ProblemError('dependency_unavailable');
    return deps.choices;
  };
  router.use('/me/lapse-choices', deps.guards.requireMember());
  router.use('/me/international', deps.guards.requireMember());
  router.use('/me/safety-briefing/ack', deps.guards.requireMember());
  router.openapi(lapseChoicesPutRoute, async (c) =>
    c.json(await service().saveLapseChoices(currentMember(c).memberId, c.req.valid('json')), 200),
  );
  router.openapi(internationalPutRoute, async (c) =>
    c.json(
      await service().saveInternational(currentMember(c).memberId, c.req.valid('json').countries),
      200,
    ),
  );
  router.openapi(safetyBriefingAckRoute, async (c) =>
    c.json(
      await service().acknowledgeBriefing(currentMember(c).memberId, c.req.valid('json')),
      200,
    ),
  );
  return router;
};
