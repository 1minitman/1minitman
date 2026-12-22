import {
  myPrivacyRequestCreateRoute,
  myPrivacyRequestsRoute,
  PRIVACY_REQUEST_MEMBER_STATUSES,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { rateLimit, type RateLimits } from '../../../platform/rate-limit';
import type { MemberPrivacyRequests } from '../infrastructure/member-privacy-request-store';

// `POST` and `GET /v1/me/privacy-requests` (P-0802, TRX-577; GAP-MOD16-63; coordinator rulings of
// 21 Dec 2026). Active, restricted, suspended and banned members; a suspended or banned member's
// limited session asks the DPO here (AS2's deletion refuses them).

/** `rate_limit_policies` key of the open step: 5 a day per member (migration 0233). */
export const PRIVACY_REQUEST_RATE_POLICY = 'privacy.request';

export interface MemberPrivacyRequestRoutesDeps {
  guards: MemberGuards;
  rateLimits: RateLimits;
  idempotency: IdempotencyStore;
  /** Absent: both routes answer 503 after their guard. */
  requests?: MemberPrivacyRequests;
}

export const mountMemberPrivacyRequestRoutes = (
  router: Router,
  deps: MemberPrivacyRequestRoutesDeps,
): Router => {
  const need = () => {
    if (!deps.requests) throw new ProblemError('dependency_unavailable');
    return deps.requests;
  };
  const member = deps.guards.requireMember({ allow: PRIVACY_REQUEST_MEMBER_STATUSES });
  // The key runs before the limiter, so a resend of an accepted request answers the stored 201
  // without spending the member's allowance.
  router.on(
    'POST',
    '/me/privacy-requests',
    member,
    idempotent(deps.idempotency),
    rateLimit(deps.rateLimits, PRIVACY_REQUEST_RATE_POLICY),
  );
  router.on('GET', '/me/privacy-requests', member);

  router.openapi(myPrivacyRequestCreateRoute, async (c) => {
    const body = c.req.valid('json');
    const made = await need().open(currentMember(c).memberId, {
      kind: body.kind,
      field: body.field ?? null,
    });
    return c.json(made, 201);
  });

  router.openapi(myPrivacyRequestsRoute, async (c) => {
    const items = await need().list(currentMember(c).memberId);
    return c.json({ items }, 200);
  });

  return router;
};
