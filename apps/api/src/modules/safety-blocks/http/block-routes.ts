import { blockCreateRoute, blockDeleteRoute, myBlockedRoute } from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { BlockService } from '../application/blocks';

// `POST /v1/blocks`, `DELETE /v1/blocks/{id}`, `GET /v1/me/blocked` (MOD-09-API-03, P-0484; H4,
// H5). Block secrecy (rule 12): no answer here or anywhere names a block to the member blocked.

export interface BlockRoutesDeps {
  guards: MemberGuards;
  /** Absent (documents, tests of other modules): the routes answer 503. */
  blocks?: BlockService;
}

export const mountBlockRoutes = (router: Router, deps: BlockRoutesDeps): Router => {
  router.on('POST', '/blocks', deps.guards.requireMember());
  router.openapi(blockCreateRoute, async (c) => {
    if (!deps.blocks) throw new ProblemError('dependency_unavailable');
    const { created, block } = await deps.blocks.block(
      currentMember(c).memberId,
      c.req.valid('json'),
    );
    return created ? c.json(block, 201) : c.json(block, 200);
  });

  router.on('DELETE', '/blocks/:id', deps.guards.requireMember());
  router.openapi(blockDeleteRoute, async (c) => {
    if (!deps.blocks) throw new ProblemError('dependency_unavailable');
    await deps.blocks.unblock(currentMember(c).memberId, c.req.valid('param').id);
    return c.body(null, 204);
  });

  router.on('GET', '/me/blocked', deps.guards.requireMember());
  router.openapi(myBlockedRoute, async (c) => {
    if (!deps.blocks) throw new ProblemError('dependency_unavailable');
    return c.json(await deps.blocks.list(currentMember(c).memberId, c.req.valid('query')), 200);
  });
  return router;
};
