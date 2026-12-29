import {
  accountStatusRoute,
  appealCreateRoute,
  LIVE_MEMBER_STATUSES,
} from '@1minitman/contracts/routes';
import { ProblemError } from '../../../platform/errors';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import type { AppealService } from '../application/appeals';
import type { StandingService } from '../application/standing';

/**
 * TRX-005 (GAP-MOD05-02): suspended and banned members sign in to a limited session that reaches
 * these routes; every status but `deleted` does (as `GET /v1/me`, GAP-MOD03-75).
 */
export const STANDING_STATUSES = LIVE_MEMBER_STATUSES;

export interface StandingRoutesDeps {
  guards: MemberGuards;
  /** P-1172 (TRX-946): an optional `Idempotency-Key` on `POST /v1/appeals`. */
  idempotency: IdempotencyStore;
  standing?: StandingService;
  appeals?: AppealService;
}

/** `GET /v1/me/account-status`, `POST /v1/appeals` (MOD-05-API-07). Absent services answer 503. */
export const mountStandingRoutes = (router: Router, deps: StandingRoutesDeps): Router => {
  const guard = deps.guards.requireMember({ allow: STANDING_STATUSES });
  router.use('/me/account-status', guard);
  router.use('/appeals', guard);
  // P-1172 (TRX-946): after the guard; a retry after a lost answer gets the appeal, not 409
  // `already_requested`.
  router.on('POST', '/appeals', idempotent(deps.idempotency, { required: false }));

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
