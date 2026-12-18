import {
  groupJoinRoute,
  groupLeaveRoute,
  groupMemberApproveRoute,
  groupMemberDeclineRoute,
  groupMemberRemoveRoute,
  groupMuteRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { GroupsMembership } from '../application/groups-membership';

// D13 and D13A membership (MOD-12-API-04, P-0547). Each write is held by its definer in 0146;
// a repeat is safe (join answers the membership it holds, leave and the decisions do nothing more).

export interface GroupsMembershipRoutesDeps {
  guards: MemberGuards;
  /** Absent (documents, tests of other modules): the routes answer 503. */
  groups?: GroupsMembership;
}

const ID = '{[0-9a-fA-F-]{36}}';

export const mountGroupsMembershipRoutes = (
  router: Router,
  deps: GroupsMembershipRoutesDeps,
): Router => {
  const need = () => {
    if (!deps.groups) throw new ProblemError('dependency_unavailable');
    return deps.groups;
  };
  const member = deps.guards.requireMember();
  router.on('POST', [`/groups/:id${ID}/join`, `/groups/:id${ID}/leave`], member);
  router.on('PUT', `/groups/:id${ID}/mute`, member);
  router.on('POST', `/groups/:id${ID}/members/:userId${ID}/*`, member);
  router.openapi(groupJoinRoute, async (c) =>
    c.json((await need().join(currentMember(c).memberId, c.req.valid('param').id)) as never, 200),
  );
  router.openapi(groupLeaveRoute, async (c) => {
    await need().leave(currentMember(c).memberId, c.req.valid('param').id);
    return c.body(null, 204);
  });
  router.openapi(groupMuteRoute, async (c) =>
    c.json(
      (await need().mute(
        currentMember(c).memberId,
        c.req.valid('param').id,
        c.req.valid('json').muted,
      )) as never,
      200,
    ),
  );
  for (const [route, act] of [
    [groupMemberApproveRoute, 'approve'],
    [groupMemberDeclineRoute, 'decline'],
    [groupMemberRemoveRoute, 'remove'],
  ] as const) {
    router.openapi(route, async (c) => {
      const { id, userId } = c.req.valid('param');
      return c.json((await need()[act](currentMember(c).memberId, id, userId)) as never, 200);
    });
  }
  return router;
};
