import { accountStatusRoute, appealCreateRoute } from '@1minitman/contracts/routes';
import { ProblemError } from '../../../platform/errors';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import type { Router } from '../../../platform/http/router';
import type { AppealService } from '../application/appeals';
import type { StandingService } from '../application/standing';
import type { AccountStatus } from '../domain/standing';

/**
 * TRX-005 (GAP-MOD05-02): suspended and banned members sign in to a limited session that reaches
 * these routes; every status but `deleted` does (as `GET /v1/me`, GAP-MOD03-75).
 */
export const STANDING_STATUSES: readonly AccountStatus[] = [
  'onboarding',
  'active',
  'restricted',
  'suspended',
  'banned',
  'deletion_pending',
];

export interface StandingRoutesDeps {
  guards: MemberGuards;
  standing?: StandingService;
  appeals?: AppealService;
}

/** `GET /v1/me/account-status`, `POST /v1/appeals` (MOD-05-API-07). Absent services answer 503. */
export const mountStandingRoutes = (router: Router, deps: StandingRoutesDeps): Router => {
  const guard = deps.guards.requireMember({ allow: STANDING_STATUSES });
  router.use('/me/account-status', guard);
  router.use('/appeals', guard);

  router.openapi(accountStatusRoute, async (c) => {
    if (!deps.standing) throw new ProblemError('dependency_unavailable');
    return c.json((await deps.standing.read(currentMember(c).memberId)) as never, 200);
  });

  router.openapi(appealCreateRoute, async (c) => {
    if (!deps.appeals) throw new ProblemError('dependency_unavailable');
    const appeal = await deps.appeals.submit(currentMember(c).memberId, c.req.valid('json'));
    return c.json(appeal as never, 201);
  });

  return router;
};
