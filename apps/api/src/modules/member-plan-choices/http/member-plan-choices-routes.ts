import {
  internationalGetRoute,
  internationalPutRoute,
  lapseChoicesGetRoute,
  lapseChoicesPutRoute,
  pendingActionPostRoute,
  safetyBriefingAckRoute,
  upgradeRoute,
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
  router.use('/upgrade', deps.guards.requireMember());
  router.use('/pending-actions', deps.guards.requireMember());
  router.openapi(lapseChoicesGetRoute, async (c) =>
    c.json(await service().readLapseChoices(currentMember(c).memberId), 200),
  );
  router.openapi(lapseChoicesPutRoute, async (c) =>
    c.json(await service().saveLapseChoices(currentMember(c).memberId, c.req.valid('json')), 200),
  );
  router.openapi(internationalGetRoute, async (c) =>
    c.json(await service().readInternational(currentMember(c).memberId), 200),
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
  // P-0877 (TRX-652, GAP-MOD10-01): D15's steps and the paywall's pending action.
  router.openapi(upgradeRoute, async (c) => {
    // P-0919: only an app read completes the open action (the app performs it).
    const { memberId, clientKind } = currentMember(c);
    return c.json(await service().upgrade(memberId, c.req.valid('query').plan, clientKind), 200);
  });
  router.openapi(pendingActionPostRoute, async (c) =>
    c.json(
      await service().recordPendingAction(currentMember(c).memberId, c.req.valid('json')),
      201,
    ),
  );
  return router;
};
