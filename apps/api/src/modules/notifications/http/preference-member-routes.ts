import {
  getNotificationPreferencesRoute,
  listActivityRoute,
  readAllActivityRoute,
  updateNotificationPreferencesRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { MemberActivity } from '../infrastructure/member-activity';
import type { MemberPreferences } from '../infrastructure/member-preferences';

// NT1 preferences and the D16 inbox (MOD-11-API-03; TRX-190; GAP-MOD11-03, GAP-MOD11-71).

export interface PreferenceMemberDeps {
  guards: MemberGuards;
  /** Absent (documents, tests of other modules): the routes refuse with 503. */
  preferences?: MemberPreferences;
  activity?: MemberActivity;
  /**
   * After read-all commits: clears `badge:{user_id}` and publishes `inbox.changed`, so the
   * member's other devices refresh. It logs its own failure (rule 23: nothing about the member)
   * and does not throw; the rows stay read and the badge rebuilds on read.
   */
  inboxChanged?: (memberId: string) => Promise<void>;
}

export const mountPreferenceMemberRoutes = (router: Router, deps: PreferenceMemberDeps): Router => {
  const need = <T>(dep: T | undefined): T => {
    if (!dep) throw new ProblemError('dependency_unavailable');
    return dep;
  };
  const member = deps.guards.requireMember();

  router.on(['GET', 'PUT'], '/me/notification-preferences', member);
  router.on('GET', '/me/activity', member);
  router.on('POST', '/me/activity/read-all', member);

  router.openapi(getNotificationPreferencesRoute, async (c) => {
    const answer = await need(deps.preferences).read(currentMember(c).memberId);
    c.header('Cache-Control', 'no-store');
    return c.json(answer, 200);
  });
  router.openapi(updateNotificationPreferencesRoute, async (c) => {
    const answer = await need(deps.preferences).update(
      currentMember(c).memberId,
      c.req.valid('json'),
    );
    c.header('Cache-Control', 'no-store');
    return c.json(answer, 200);
  });
  router.openapi(listActivityRoute, async (c) => {
    const page = await need(deps.activity).list(currentMember(c).memberId, c.req.valid('query'));
    c.header('Cache-Control', 'no-store');
    return c.json(page, 200);
  });
  router.openapi(readAllActivityRoute, async (c) => {
    const memberId = currentMember(c).memberId;
    const marked = await need(deps.activity).readAll(memberId);
    if (marked > 0 && deps.inboxChanged) {
      await deps.inboxChanged(memberId).catch(() => undefined);
    }
    return c.body(null, 204);
  });

  return router;
};
