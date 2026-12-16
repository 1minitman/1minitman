import {
  myReportsRoute,
  reportCreateRoute,
  REPORT_MEMBER_STATUSES,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { rateLimit, type RateLimits } from '../../../platform/rate-limit';
import type { Reports } from '../application/reports';

export interface ReportRoutesDeps {
  guards: MemberGuards;
  rateLimits: RateLimits;
  idempotency: IdempotencyStore;
  reports?: Reports;
}

/**
 * H3 reports (MOD-09-API-04; plan §4.1): `POST /v1/reports` under `reports.user` (20 a day, rule 6)
 * with `Idempotency-Key`, and the caller's own list. Restricted and suspended members can still
 * report where the app is reachable (plan §7; a suspended member sees H6), so both are admitted
 * beside active members.
 */
export const mountReportRoutes = (router: Router, deps: ReportRoutesDeps): Router => {
  const need = () => {
    if (!deps.reports) throw new ProblemError('dependency_unavailable');
    return deps.reports;
  };
  const member = deps.guards.requireMember({ allow: REPORT_MEMBER_STATUSES });

  router.on(
    'POST',
    '/reports',
    member,
    rateLimit(deps.rateLimits, 'reports.user'),
    // The contract makes the key optional (a Recommendation); a sent key is honoured.
    idempotent(deps.idempotency, { required: false }),
  );
  router.openapi(reportCreateRoute, async (c) =>
    c.json(await need().file(currentMember(c).memberId, c.req.valid('json')), 201),
  );

  router.on('GET', '/me/reports', member);
  router.openapi(myReportsRoute, async (c) =>
    c.json(await need().listMine(currentMember(c).memberId, c.req.valid('query')), 200),
  );

  return router;
};
