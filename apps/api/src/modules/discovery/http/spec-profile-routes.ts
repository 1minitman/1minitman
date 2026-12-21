import {
  myHiddenRoute,
  specHideRoute,
  specProfileRoute,
  specUnhideRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { HideList, SpecProfiles } from '../application/spec-profile';

// D4 (MOD-07-API-05, P-0431; rules 18 and 22; TRX-235). Hide and unhide are mounted now; the
// profile read needs the photo signer and the consent adapter, so it stays docs-only and its
// mount is called by the follow-up that wires them.

const need = <T>(value: T | undefined): T => {
  if (!value) throw new ProblemError('dependency_unavailable');
  return value;
};

export interface HideRoutesDeps {
  guards: MemberGuards;
  /** Absent (documents, tests of other modules): the routes answer 503. */
  hideList?: HideList;
}

export interface SpecProfileRoutesDeps {
  guards: MemberGuards;
  /** Absent: the route answers 503. */
  specs?: SpecProfiles;
}

/** `POST /v1/specs/{userId}/hide` and `DELETE /v1/me/hidden/{userId}`: 204, naturally idempotent. */
export const mountHideRoutes = (router: Router, deps: HideRoutesDeps): Router => {
  const member = deps.guards.requireMember();
  router.on('POST', '/specs/:userId/hide', member);
  router.on('DELETE', '/me/hidden/:userId', member);
  router.on('GET', '/me/hidden', member);
  router.openapi(specHideRoute, async (c) => {
    await need(deps.hideList).hide(currentMember(c).memberId, c.req.valid('param').userId);
    return c.body(null, 204);
  });
  router.openapi(specUnhideRoute, async (c) => {
    await need(deps.hideList).unhide(currentMember(c).memberId, c.req.valid('param').userId);
    return c.body(null, 204);
  });
  // H5's hidden list (P-0752, TRX-529).
  router.openapi(myHiddenRoute, async (c) =>
    c.json(await need(deps.hideList).list(currentMember(c).memberId, c.req.valid('query')), 200),
  );
  return router;
};

/** `GET /v1/specs/{userId}`: mounted by the follow-up that wires the signer and the consent. */
export const mountSpecProfileRoute = (router: Router, deps: SpecProfileRoutesDeps): Router => {
  router.on('GET', '/specs/:userId', deps.guards.requireMember());
  router.openapi(specProfileRoute, async (c) =>
    c.json(
      (await need(deps.specs).view(
        currentMember(c).memberId,
        c.req.valid('param').userId,
      )) as never,
      200,
    ),
  );
  return router;
};
