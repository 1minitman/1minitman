import { badgeLivenessResultRoute, badgeLivenessSessionRoute } from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { LivenessStep } from '../application/liveness-step';

export interface LivenessRoutesDeps {
  guards: MemberGuards;
  /** Absent: both routes answer 503. */
  liveness?: LivenessStep;
}

/** `POST /v1/verification/liveness/session` and `/result`: B5 (MOD-06-API-04). */
export const mountLivenessRoutes = (router: Router, deps: LivenessRoutesDeps): Router => {
  router.use('/verification/liveness/*', deps.guards.requireMember());
  const liveness = () => {
    if (!deps.liveness) throw new ProblemError('dependency_unavailable');
    return deps.liveness;
  };

  router.openapi(badgeLivenessSessionRoute, async (c) => {
    const body = c.req.valid('json') as { badge_context?: unknown } | undefined;
    const opened = await liveness().startSession(currentMember(c).memberId, {
      badgeContext: body?.badge_context,
    });
    return c.json(opened, 200);
  });

  router.openapi(badgeLivenessResultRoute, async (c) => {
    const body = c.req.valid('json');
    const done = await liveness().result(
      currentMember(c).memberId,
      'manual_review' in body ? { manualReview: true } : { sessionId: body.session_id },
    );
    return c.json(done as never, 200);
  });

  return router;
};
