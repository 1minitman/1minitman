import { badgePhoneConfirmRoute, badgePhoneStartRoute } from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { PhoneStep } from '../application/phone-step';

export interface PhoneStepRoutesDeps {
  guards: MemberGuards;
  /** Absent (no code sender or application tracking yet): both routes answer 503. */
  phone?: PhoneStep;
}

/** `POST /v1/verification/phone/start` and `/confirm`: B1 and B2 (MOD-06-API-03). */
export const mountPhoneStepRoutes = (router: Router, deps: PhoneStepRoutesDeps): Router => {
  router.use('/verification/phone/*', deps.guards.requireMember());
  const phone = () => {
    if (!deps.phone) throw new ProblemError('dependency_unavailable');
    return deps.phone;
  };

  router.openapi(badgePhoneStartRoute, async (c) => {
    const body = c.req.valid('json');
    const sent = await phone().start(currentMember(c).memberId, {
      e164: body.e164,
      channel: body.channel,
      badgeContext: body.badge_context,
    });
    return c.json(sent, 200);
  });

  router.openapi(badgePhoneConfirmRoute, async (c) => {
    const body = c.req.valid('json');
    const done = await phone().confirm(currentMember(c).memberId, {
      challengeId: body.challenge_id,
      code: body.code,
      badgeContext: body.badge_context,
    });
    return c.json(done as never, 200);
  });

  return router;
};
