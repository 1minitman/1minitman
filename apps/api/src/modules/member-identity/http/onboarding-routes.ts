import type { OnboardingStepRequestSchema } from '@1minitman/contracts';
import {
  onboardingCompleteRoute,
  onboardingStepRoute,
  ONBOARDING_MEMBER_STATUSES,
} from '@1minitman/contracts/routes';
import type { z } from '@hono/zod-openapi';
import { currentMember, type MemberGuards } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { Onboarding, OnboardingInput } from '../application/onboarding';

/** What the onboarding routes need; without `onboarding` both answer 503 after the guard. */
export interface OnboardingRoutesDeps {
  guards: MemberGuards;
  onboarding?: Onboarding;
}

type StepBody = z.infer<typeof OnboardingStepRequestSchema>;

const toInput = (body: StepBody): OnboardingInput => {
  switch (body.step) {
    case 'name':
      return { step: 'name', firstName: body.first_name, lastName: body.last_name ?? null };
    case 'password':
      return { step: 'password', password: body.password };
    case 'birth_date':
      return { step: 'birth_date', birthDate: body.birth_date };
    case 'gender':
      return { step: 'gender', gender: body.gender };
    case 'interested_in':
      return { step: 'interested_in', interestedIn: body.interested_in };
    case 'intention':
      return { step: 'intention', intention: body.intention };
  }
};

/** `PATCH /v1/me/onboarding` and `POST /v1/me/onboarding/complete` (MOD-03-API-03b). */
export const mountOnboardingRoutes = (router: Router, deps: OnboardingRoutesDeps): Router => {
  router.on(
    'PATCH',
    '/me/onboarding',
    deps.guards.requireMember({ allow: ONBOARDING_MEMBER_STATUSES }),
  );
  router.on(
    'POST',
    '/me/onboarding/complete',
    deps.guards.requireMember({ allow: ONBOARDING_MEMBER_STATUSES }),
  );

  router.openapi(onboardingStepRoute, async (c) => {
    if (!deps.onboarding) throw new ProblemError('dependency_unavailable');
    const { memberId, sessionId } = currentMember(c);
    const saved = await deps.onboarding.save({ memberId, sessionId }, toInput(c.req.valid('json')));
    return c.json({ onboarding_step: saved.step }, 200);
  });

  router.openapi(onboardingCompleteRoute, async (c) => {
    if (!deps.onboarding) throw new ProblemError('dependency_unavailable');
    const { memberId, sessionId } = currentMember(c);
    return c.json(await deps.onboarding.complete({ memberId, sessionId }), 200);
  });

  return router;
};
