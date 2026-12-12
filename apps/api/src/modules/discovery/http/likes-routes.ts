import {
  likesFilterRoute,
  likesListRoute,
  likesSummaryRoute,
  matchesListRoute,
  matchViewRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { Likes, LikesSettings } from '../application/likes';
import type { MatchViews } from '../application/match-view';

// D7, D7F, D5 and MF1 (MOD-07-API-06, P-0432; rules 19–21). The summary and the filter are mounted
// now; the list and the match read build cards with the photo signer and the consent adapter, so
// they stay docs-only and their mounts are called by the deck's follow-up.

const need = <T>(value: T | undefined): T => {
  if (!value) throw new ProblemError('dependency_unavailable');
  return value;
};

export interface LikesRoutesDeps {
  guards: MemberGuards;
  /** Absent (documents, tests of other modules): the routes answer 503. */
  settings?: LikesSettings;
}

export interface LikesListRoutesDeps {
  guards: MemberGuards;
  likes?: Likes;
}

export interface MatchViewRoutesDeps {
  guards: MemberGuards;
  matches?: MatchViews;
}

/** `GET /v1/likes/summary` and `PUT /v1/me/likes-filter`. */
export const mountLikesRoutes = (router: Router, deps: LikesRoutesDeps): Router => {
  const member = deps.guards.requireMember();
  router.on('GET', '/likes/summary', member);
  router.on('PUT', '/me/likes-filter', member);
  router.openapi(likesSummaryRoute, async (c) =>
    c.json((await need(deps.settings).summary(currentMember(c).memberId)) as never, 200),
  );
  router.openapi(likesFilterRoute, async (c) =>
    c.json(
      (await need(deps.settings).saveFilter(
        currentMember(c).memberId,
        c.req.valid('json'),
      )) as never,
      200,
    ),
  );
  return router;
};

/** `GET /v1/likes`: mounted by the follow-up that wires the signer. */
export const mountLikesListRoute = (router: Router, deps: LikesListRoutesDeps): Router => {
  router.on('GET', '/likes', deps.guards.requireMember());
  router.openapi(likesListRoute, async (c) =>
    c.json(
      (await need(deps.likes).list(currentMember(c).memberId, c.req.valid('query'))) as never,
      200,
    ),
  );
  return router;
};

/**
 * `GET /v1/matches/{id}` and `GET /v1/matches` (MOD-08-API-02, P-0447): mounted together by the
 * follow-up that wires the signer and the consent; both stay docs-only until then.
 */
export const mountMatchViewRoute = (router: Router, deps: MatchViewRoutesDeps): Router => {
  router.on('GET', '/matches', deps.guards.requireMember());
  router.openapi(matchesListRoute, async (c) =>
    c.json(
      (await need(deps.matches).fresh(
        currentMember(c).memberId,
        c.req.valid('query').cursor,
      )) as never,
      200,
    ),
  );
  router.on('GET', '/matches/:id', deps.guards.requireMember());
  router.openapi(matchViewRoute, async (c) =>
    c.json(
      (await need(deps.matches).view(currentMember(c).memberId, c.req.valid('param').id)) as never,
      200,
    ),
  );
  return router;
};
