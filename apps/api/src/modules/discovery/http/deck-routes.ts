import { discoveryDeckRoute } from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { Deck } from '../application/deck';

// D1 (MOD-07-API-02, P-0428; mounted by part b, P-0621, TRX-404): `GET /v1/discovery/deck`.

export interface DeckRouteDeps {
  guards: MemberGuards;
  /** Absent (documents, tests of other modules): the route answers 503. */
  deck?: Deck;
}

export const mountDeckRoute = (router: Router, deps: DeckRouteDeps): Router => {
  router.on('GET', '/discovery/deck', deps.guards.requireMember());
  router.openapi(discoveryDeckRoute, async (c) => {
    if (!deps.deck) throw new ProblemError('dependency_unavailable');
    return c.json(
      (await deps.deck.deck(currentMember(c).memberId, c.req.valid('query').tab)) as never,
      200,
    );
  });
  return router;
};
