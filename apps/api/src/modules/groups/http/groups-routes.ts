import { groupDetailRoute, groupsListRoute } from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { setETag } from '../../../platform/concurrency/if-match';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { GroupsReads } from '../application/groups';
import { epochMicros } from '../application/groups-invites';

// D12 and D13A reads (MOD-12-API-02, P-0534). The other Groups routes stay docs-only until their
// tasks (MOD-12-API-03 to -08) mount them; `GET /v1/groups/invite-candidates` (MOD-12-API-05) is
// a fixed path, so `mountGroupsInvitesRoutes` is mounted before these.

export interface GroupsRoutesDeps {
  guards: MemberGuards;
  /** Absent (documents, tests of other modules): the routes answer 503. */
  groups?: GroupsReads;
}

const need = (deps: GroupsRoutesDeps) => {
  if (!deps.groups) throw new ProblemError('dependency_unavailable');
  return deps.groups;
};

/** `GET /v1/groups` and `GET /v1/groups/{id}`. */
export const mountGroupsReadRoutes = (router: Router, deps: GroupsRoutesDeps): Router => {
  const member = deps.guards.requireMember();
  // `:id` is a UUID, so the fixed `/groups/invite-candidates` is not taken for a group id.
  router.on('GET', ['/groups', '/groups/:id{[0-9a-fA-F-]{36}}'], member);
  router.openapi(groupsListRoute, async (c) =>
    c.json((await need(deps).list(currentMember(c).memberId, c.req.valid('query'))) as never, 200),
  );
  router.openapi(groupDetailRoute, async (c) => {
    const group = await need(deps).detail(currentMember(c).memberId, c.req.valid('param').id);
    // The version `PATCH /v1/groups/{id}` names in `If-Match` (MOD-12-API-08).
    setETag(c, epochMicros(group.updated_at));
    return c.json(group as never, 200);
  });
  return router;
};
