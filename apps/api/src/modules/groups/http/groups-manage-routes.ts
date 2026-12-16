import {
  groupDeleteRoute,
  groupMemberRoleRoute,
  groupMessagePinRoute,
  groupMessageUnpinRoute,
  groupPatchRoute,
  groupPinnedRoute,
  groupTransferRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { expectedVersion, requireIfMatch, setETag } from '../../../platform/concurrency/if-match';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { GroupsManage } from '../application/groups-manage';

// The owner and admin controls (MOD-12-API-08, P-0580): edit with If-Match, delete, roles,
// transfer, pins and the pinned strip. Each is held by its definer in 0175.

export interface GroupsManageRoutesDeps {
  guards: MemberGuards;
  /** Absent (documents, tests of other modules): the routes answer 503. */
  manage?: GroupsManage;
}

const ID = '{[0-9a-fA-F-]{36}}';

export const mountGroupsManageRoutes = (router: Router, deps: GroupsManageRoutesDeps): Router => {
  const need = () => {
    if (!deps.manage) throw new ProblemError('dependency_unavailable');
    return deps.manage;
  };
  const member = deps.guards.requireMember();
  router.on('PATCH', `/groups/:id${ID}`, member, requireIfMatch());
  router.on('DELETE', `/groups/:id${ID}`, member);
  router.on('PUT', `/groups/:id${ID}/members/:userId${ID}/role`, member);
  router.on('POST', `/groups/:id${ID}/transfer`, member);
  router.on(['PUT', 'DELETE'], `/groups/:id${ID}/messages/:messageId${ID}/pin`, member);
  router.on('GET', `/groups/:id${ID}/pinned`, member);
  router.openapi(groupPatchRoute, async (c) => {
    const { group, version } = await need().update(
      currentMember(c).memberId,
      c.req.valid('param').id,
      expectedVersion(c),
      c.req.valid('json'),
    );
    setETag(c, version);
    return c.json(group as never, 200);
  });
  router.openapi(groupDeleteRoute, async (c) => {
    await need().remove(currentMember(c).memberId, c.req.valid('param').id);
    return c.body(null, 204);
  });
  router.openapi(groupMemberRoleRoute, async (c) => {
    const { id, userId } = c.req.valid('param');
    return c.json(
      (await need().setRole(
        currentMember(c).memberId,
        id,
        userId,
        c.req.valid('json').role,
      )) as never,
      200,
    );
  });
  router.openapi(groupTransferRoute, async (c) => {
    const { group, version } = await need().transfer(
      currentMember(c).memberId,
      c.req.valid('param').id,
      c.req.valid('json').user_id,
    );
    setETag(c, version);
    return c.json(group as never, 200);
  });
  for (const [route, pinned] of [
    [groupMessagePinRoute, true],
    [groupMessageUnpinRoute, false],
  ] as const) {
    router.openapi(route, async (c) => {
      const { id, messageId } = c.req.valid('param');
      await need().pin(currentMember(c).memberId, id, messageId, pinned);
      return c.body(null, 204);
    });
  }
  router.openapi(groupPinnedRoute, async (c) =>
    c.json((await need().pinned(currentMember(c).memberId, c.req.valid('param').id)) as never, 200),
  );
  return router;
};
