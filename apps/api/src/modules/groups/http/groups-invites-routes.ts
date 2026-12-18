import {
  groupInviteAcceptRoute,
  groupInviteCandidatesRoute,
  groupInviteDeclineRoute,
  groupInvitesSendRoute,
  groupMembersRoute,
  myGroupInvitesRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { GroupsInvites } from '../application/groups-invites';

// GC3 and D13A invites and members (MOD-12-API-05, P-0550). Each write is held by its definer in
// 0149; a repeated answer is refused as `not_pending`, a repeated send skips `already_invited`.

export interface GroupsInvitesRoutesDeps {
  guards: MemberGuards;
  /** Absent (documents, tests of other modules): the routes answer 503. */
  invites?: GroupsInvites;
}

const ID = '{[0-9a-fA-F-]{36}}';

export const mountGroupsInvitesRoutes = (router: Router, deps: GroupsInvitesRoutesDeps): Router => {
  const need = () => {
    if (!deps.invites) throw new ProblemError('dependency_unavailable');
    return deps.invites;
  };
  const member = deps.guards.requireMember();
  // `/groups/invite-candidates` is a fixed path: this router is mounted before the reads, so it is
  // never taken for `/groups/{id}`.
  router.on('POST', `/groups/:id${ID}/invites`, member);
  router.on('GET', `/groups/:id${ID}/members`, member);
  router.on('GET', ['/me/group-invites', '/groups/invite-candidates'], member);
  router.on('POST', `/group-invites/:id${ID}/*`, member);
  router.openapi(groupInvitesSendRoute, async (c) =>
    c.json(
      (await need().send(
        currentMember(c).memberId,
        c.req.valid('param').id,
        c.req.valid('json').invitee_ids,
      )) as never,
      200,
    ),
  );
  router.openapi(myGroupInvitesRoute, async (c) =>
    c.json(
      (await need().mine(currentMember(c).memberId, c.req.valid('query').cursor)) as never,
      200,
    ),
  );
  router.openapi(groupInviteCandidatesRoute, async (c) => {
    const query = c.req.valid('query');
    return c.json(
      (await need().candidates(currentMember(c).memberId, query.q, query.cursor)) as never,
      200,
    );
  });
  router.openapi(groupInviteAcceptRoute, async (c) =>
    c.json((await need().accept(currentMember(c).memberId, c.req.valid('param').id)) as never, 200),
  );
  router.openapi(groupInviteDeclineRoute, async (c) =>
    c.json(
      (await need().decline(currentMember(c).memberId, c.req.valid('param').id)) as never,
      200,
    ),
  );
  router.openapi(groupMembersRoute, async (c) => {
    const query = c.req.valid('query');
    return c.json(
      (await need().members(
        currentMember(c).memberId,
        c.req.valid('param').id,
        query.status ?? 'active',
        query.cursor,
      )) as never,
      200,
    );
  });
  return router;
};
