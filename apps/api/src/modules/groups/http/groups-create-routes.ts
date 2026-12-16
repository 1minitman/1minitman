import { groupCreateRoute } from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import type { GroupsCreate } from '../application/groups-create';

// GC1–GC5 create (MOD-12-API-03, P-0545). The first member route behind the platform
// Idempotency-Key middleware: a retried create replays the first answer, never a second group.

export interface GroupsCreateRoutesDeps {
  guards: MemberGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): the route answers 503. */
  groups?: GroupsCreate;
}

/** `POST /v1/groups`. */
export const mountGroupsCreateRoutes = (router: Router, deps: GroupsCreateRoutesDeps): Router => {
  router.on('POST', '/groups', deps.guards.requireMember(), idempotent(deps.idempotency));
  router.openapi(groupCreateRoute, async (c) => {
    if (!deps.groups) throw new ProblemError('dependency_unavailable');
    return c.json(
      (await deps.groups.create(currentMember(c).memberId, c.req.valid('json'))) as never,
      201,
    );
  });
  return router;
};
