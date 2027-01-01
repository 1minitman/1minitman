import { ONBOARDING_MEMBER_STATUSES, openNotificationRoute } from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { MemberNotificationOpens } from '../infrastructure/member-notification-opens';

// `POST /v1/me/notifications/{id}/opened` (P-1384; NT1; TRX-037, TRX-1159; GAP-STD18-04).

export interface NotificationMemberDeps {
  guards: MemberGuards;
  /** Absent (documents, tests of other modules): the route refuses with 503. */
  opens?: MemberNotificationOpens;
}

export const mountNotificationMemberRoutes = (
  router: Router,
  deps: NotificationMemberDeps,
): Router => {
  // A push can reach a member still in sign-up (push tokens are taken from C7 on).
  const member = deps.guards.requireMember({ allow: ONBOARDING_MEMBER_STATUSES });

  router.on('POST', '/me/notifications/:id/opened', member);
  router.openapi(openNotificationRoute, async (c) => {
    if (!deps.opens) throw new ProblemError('dependency_unavailable');
    const opened = await deps.opens.open(currentMember(c).memberId, c.req.valid('param').id);
    if (!opened) throw new ProblemError('not_found');
    return c.body(null, 204);
  });

  return router;
};
