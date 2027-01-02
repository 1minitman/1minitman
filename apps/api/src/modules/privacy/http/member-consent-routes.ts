import {
  MARKETING_CONSENT_MEMBER_STATUSES,
  marketingConsentRoute,
  myConsentsRoute,
  sensitiveConsentsRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import { inetOrNull } from '../../../platform/http/inet';
import type { Router } from '../../../platform/http/router';
import { clientIp } from '../../../platform/rate-limit';
import type { MemberConsents } from '../application/member-consents';

// `GET /v1/me/consents` and `PUT /v1/me/privacy/sensitive` (MOD-16-API-02; plan rules 9 and 10;
// TRX-377). Active and restricted members (the guard's default). Neither route logs anything of
// the request: the switches and the state are a member's special-category consent (coordinator,
// 15 Dec 2026). `PUT /v1/me/privacy/marketing` (P-1485, GAP-MOD16-73) admits every signed-in
// status, so a withdrawal is never refused by it; the use case refuses a grant outside active and
// restricted.

export interface MemberConsentRoutesDeps {
  guards: MemberGuards;
  /** Absent: every route answers 503 after its guard. */
  consents?: MemberConsents;
}

export const mountMemberConsentRoutes = (router: Router, deps: MemberConsentRoutesDeps): Router => {
  const need = () => {
    if (!deps.consents) throw new ProblemError('dependency_unavailable');
    return deps.consents;
  };
  router.on('GET', '/me/consents', deps.guards.requireMember());
  router.on('PUT', '/me/privacy/sensitive', deps.guards.requireMember());
  router.on(
    'PUT',
    '/me/privacy/marketing',
    deps.guards.requireMember({ allow: MARKETING_CONSENT_MEMBER_STATUSES }),
  );

  router.openapi(myConsentsRoute, async (c) => {
    const consents = need();
    const { limit, cursor } = c.req.valid('query');
    const read = await consents.read(currentMember(c).memberId, {
      limit,
      ...(cursor ? { cursor } : {}),
    });
    return c.json(read, 200);
  });

  router.openapi(sensitiveConsentsRoute, async (c) => {
    const consents = need();
    const body = c.req.valid('json');
    const states = await consents.setSensitive(
      currentMember(c).memberId,
      {
        ...(body.genotype === undefined ? {} : { genotype: body.genotype }),
        ...(body.faith === undefined ? {} : { faith: body.faith }),
      },
      {
        ip: inetOrNull(clientIp(c)),
        userAgent: c.req.header('user-agent')?.slice(0, 512) ?? null,
      },
    );
    return c.json(states, 200);
  });

  router.openapi(marketingConsentRoute, async (c) => {
    const consents = need();
    const { marketing } = c.req.valid('json');
    const state = await consents.setMarketing(currentMember(c).memberId, marketing, {
      ip: inetOrNull(clientIp(c)),
      userAgent: c.req.header('user-agent')?.slice(0, 512) ?? null,
    });
    return c.json(state, 200);
  });

  return router;
};
