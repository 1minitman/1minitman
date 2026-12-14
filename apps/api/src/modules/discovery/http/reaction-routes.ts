import {
  reactionCreateRoute,
  reactionRewindRoute,
  reactionUndoRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { rateLimit, type RateLimits } from '../../../platform/rate-limit';
import type { Reactions } from '../application/reactions';

/** What the three reaction routes need; without `reactions` each answers 503 after its guards. */
export interface ReactionRoutesDeps {
  guards: MemberGuards;
  rateLimits: RateLimits;
  reactions?: Reactions;
}

const PATHS = ['/reactions', '/reactions/undo', '/reactions/rewind'] as const;

/**
 * `POST /v1/reactions`, `/undo`, `/rewind` (MOD-07-API-04, P-0430; plan §4.1). A signed-in
 * member (active or restricted, the default), then `reactions.user` (120 a minute, rule 25). No
 * `Idempotency-Key`: `client_id` is the natural key and `record_reaction()` replays it (rule 2);
 * Undo and Rewind are naturally idempotent (a second call finds nothing to undo).
 */
export const mountReactionRoutes = (router: Router, deps: ReactionRoutesDeps): Router => {
  for (const path of PATHS) {
    router.on('POST', path, deps.guards.requireMember());
    router.on('POST', path, rateLimit(deps.rateLimits, 'reactions.user'));
  }
  const reactions = () => {
    if (!deps.reactions) throw new ProblemError('dependency_unavailable');
    return deps.reactions;
  };

  router.openapi(reactionCreateRoute, async (c) => {
    const body = c.req.valid('json');
    const result = await reactions().react(currentMember(c).memberId, {
      targetId: body.target_id,
      kind: body.kind,
      clientReactionId: body.client_id,
      surface: body.surface,
    });
    return c.json(result, 200);
  });
  router.openapi(reactionUndoRoute, async (c) =>
    c.json(await reactions().undo(currentMember(c).memberId, c.req.valid('json').target_id), 200),
  );
  router.openapi(reactionRewindRoute, async (c) =>
    c.json(await reactions().rewind(currentMember(c).memberId, c.req.valid('json').target_id), 200),
  );
  return router;
};
