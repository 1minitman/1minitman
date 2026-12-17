import { myConsentsRoute, sensitiveConsentsRoute } from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { clientIp } from '../../../platform/rate-limit';
import type { MemberConsents } from '../application/member-consents';

// `GET /v1/me/consents` and `PUT /v1/me/privacy/sensitive` (MOD-16-API-02; plan rules 9 and 10;
// TRX-377). Active and restricted members (the guard's default). Neither route logs anything of
// the request: the switches and the state are a member's special-category consent (coordinator,
// 15 Dec 2026).

export interface MemberConsentRoutesDeps {
  guards: MemberGuards;
  /** Absent: both routes answer 503 after their guard. */
  consents?: MemberConsents;
}

/** As MOD-03's consent route keeps it (member-setup-routes.ts). */
const IP = /^[0-9a-fA-F:.]{2,45}$/;

export const mountMemberConsentRoutes = (router: Router, deps: MemberConsentRoutesDeps): Router => {
  const need = () => {
    if (!deps.consents) throw new ProblemError('dependency_unavailable');
    return deps.consents;
  };
  router.on('GET', '/me/consents', deps.guards.requireMember());
  router.on('PUT', '/me/privacy/sensitive', deps.guards.requireMember());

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
    const ip = clientIp(c);
    const states = await consents.setSensitive(
      currentMember(c).memberId,
      {
        ...(body.genotype === undefined ? {} : { genotype: body.genotype }),
        ...(body.faith === undefined ? {} : { faith: body.faith }),
      },
      {
        ip: IP.test(ip) ? ip : null,
        userAgent: c.req.header('user-agent')?.slice(0, 512) ?? null,
      },
    );
    return c.json(states, 200);
  });

  return router;
};
