import {
  directSpecCreateRoute,
  requestAcceptRoute,
  requestDeclineRoute,
  requestsListRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import type { DirectSpecs } from '../application/direct-specs';
import { requestLanguage } from './intro-routes';

// `POST /v1/direct-specs`, `GET /v1/requests`, `POST /v1/requests/{id}/accept` and `/decline`
// (MOD-08-API-08, P-0452). A Direct Spec accepts an `Idempotency-Key` (the plan's
// recommendation); without one, `uq_dm_pending_pair` keeps a resend from making a second request.

export interface DirectSpecRoutesDeps {
  guards: MemberGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): the routes answer 503. */
  directSpecs?: DirectSpecs;
}

export const mountDirectSpecRoutes = (router: Router, deps: DirectSpecRoutesDeps): Router => {
  const need = () => {
    if (!deps.directSpecs) throw new ProblemError('dependency_unavailable');
    return deps.directSpecs;
  };
  const member = deps.guards.requireMember();
  router.on('POST', '/direct-specs', member, idempotent(deps.idempotency, { required: false }));
  router.on('GET', '/requests', member);
  // P-1172 (TRX-946): a retry after a lost answer gets the first answer, not 409 `not_pending`.
  router.on(
    'POST',
    ['/requests/:id/accept', '/requests/:id/decline'],
    member,
    idempotent(deps.idempotency, { required: false }),
  );

  router.openapi(directSpecCreateRoute, async (c) =>
    c.json(
      (await need().send(
        currentMember(c).memberId,
        c.req.valid('json'),
        requestLanguage(c.req.header('accept-language')),
      )) as never,
      200,
    ),
  );
  router.openapi(requestsListRoute, async (c) =>
    c.json((await need().list(currentMember(c).memberId, c.req.valid('query'))) as never, 200),
  );
  router.openapi(requestAcceptRoute, async (c) =>
    c.json((await need().accept(currentMember(c).memberId, c.req.valid('param').id)) as never, 200),
  );
  router.openapi(requestDeclineRoute, async (c) => {
    await need().decline(currentMember(c).memberId, c.req.valid('param').id);
    return c.body(null, 204);
  });
  return router;
};
