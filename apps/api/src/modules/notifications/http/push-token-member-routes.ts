import {
  forgetPushTokenRoute,
  registerPushTokenRoute,
  ONBOARDING_MEMBER_STATUSES,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { MemberPushTokens } from '../infrastructure/member-push-tokens';

// `POST` and `DELETE /v1/me/push-tokens` (MOD-11-API-02; C7, NT1; TRX-175; GAP-MOD11-57 to -61).

export interface PushTokenMemberDeps {
  guards: MemberGuards;
  /** Absent (documents, tests of other modules): both routes refuse with 503. */
  pushTokens?: MemberPushTokens;
}

const PATH = '/me/push-tokens';

export const mountPushTokenMemberRoutes = (router: Router, deps: PushTokenMemberDeps): Router => {
  const need = () => {
    if (!deps.pushTokens) throw new ProblemError('dependency_unavailable');
    return deps.pushTokens;
  };
  // C7 can ask for the permission before sign-up ends (GAP-MOD11-57).
  const member = deps.guards.requireMember({ allow: ONBOARDING_MEMBER_STATUSES });

  router.on(['POST', 'DELETE'], PATH, member);
  router.openapi(registerPushTokenRoute, async (c) => {
    const principal = currentMember(c);
    const token = await need().register(
      principal.memberId,
      principal.sessionId,
      c.req.valid('json'),
    );
    c.header('Cache-Control', 'no-store');
    return c.json(token, 200);
  });
  router.openapi(forgetPushTokenRoute, async (c) => {
    await need().forget(currentMember(c).memberId, c.req.valid('json').token);
    return c.body(null, 204);
  });

  return router;
};
