import {
  BILLING_READ_STATUSES,
  trialCancelRoute,
  trialEligibilityRoute,
  trialStartRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../platform/auth/member';
import { ProblemError } from '../../platform/errors';
import type { Router } from '../../platform/http/router';
import { rateLimit, type RateLimits } from '../../platform/rate-limit';
import type { Trials } from './trials';

// MOD-10-API-06 (P-0513, TRX-300): GET /v1/billing/trial, POST /v1/billing/trial/start and /cancel.

export interface TrialRoutesDeps {
  guards: MemberGuards;
  rateLimits: RateLimits;
  /** Absent (documents, other modules' tests): the routes answer 503. */
  trials?: Trials;
}

export const mountTrialRoutes = (router: Router, deps: TrialRoutesDeps): Router => {
  const member = deps.guards.requireMember();
  const need = () => {
    if (!deps.trials) throw new ProblemError('dependency_unavailable');
    return deps.trials;
  };
  const trialLimit = rateLimit(deps.rateLimits, 'billing.trial');
  // P-1245 (TRX-1019): the trial state stays readable while restricted or suspended.
  const reader = deps.guards.requireMember({ allow: BILLING_READ_STATUSES });
  router.on('GET', '/billing/trial', reader, rateLimit(deps.rateLimits, 'billing.reads'));
  router.on('POST', '/billing/trial/start', member, trialLimit);
  router.on('POST', '/billing/trial/cancel', member, trialLimit);
  router.openapi(trialEligibilityRoute, async (c) =>
    c.json(await need().eligibility(currentMember(c).memberId), 200),
  );
  router.openapi(trialStartRoute, async (c) =>
    c.json(await need().start(currentMember(c).memberId), 202),
  );
  router.openapi(trialCancelRoute, async (c) =>
    c.json(await need().cancel(currentMember(c).memberId), 200),
  );
  return router;
};
