import {
  conversationPatchRoute,
  conversationReadRoute,
  messageDeleteRoute,
  messageReactionDeleteRoute,
  messageReactionSetRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { rateLimit, type RateLimits } from '../../../platform/rate-limit';
import type { ConversationActions } from '../application/actions';

// Read marking, settings, reactions and delete (MOD-08-API-07, P-0451). Reactions carry the
// `messages.user` rate limit (the contract's route tag).

export interface ActionsRoutesDeps {
  guards: MemberGuards;
  rateLimits: RateLimits;
  /** Absent (documents, tests of other modules): the routes answer 503. */
  actions?: ConversationActions;
}

export const mountActionsRoutes = (router: Router, deps: ActionsRoutesDeps): Router => {
  const need = () => {
    if (!deps.actions) throw new ProblemError('dependency_unavailable');
    return deps.actions;
  };
  const member = deps.guards.requireMember();
  const limited = rateLimit(deps.rateLimits, 'messages.user');
  router.on('POST', '/conversations/:id/read', member);
  router.on('PATCH', '/conversations/:id', member);
  router.on(['PUT', 'DELETE'], '/messages/:id/reaction', member, limited);
  router.on('DELETE', '/messages/:id', member);

  router.openapi(conversationReadRoute, async (c) => {
    await need().read(
      currentMember(c).memberId,
      c.req.valid('param').id,
      c.req.valid('json').last_read_message_id,
    );
    return c.body(null, 204);
  });
  router.openapi(conversationPatchRoute, async (c) =>
    c.json(
      (await need().patch(
        currentMember(c).memberId,
        c.req.valid('param').id,
        c.req.valid('json'),
      )) as never,
      200,
    ),
  );
  router.openapi(messageReactionSetRoute, async (c) =>
    c.json(
      await need().setReaction(
        currentMember(c).memberId,
        c.req.valid('param').id,
        c.req.valid('json').emoji,
      ),
      200,
    ),
  );
  router.openapi(messageReactionDeleteRoute, async (c) => {
    await need().removeReaction(currentMember(c).memberId, c.req.valid('param').id);
    return c.body(null, 204);
  });
  router.openapi(messageDeleteRoute, async (c) => {
    await need().deleteMessage(currentMember(c).memberId, c.req.valid('param').id);
    return c.body(null, 204);
  });
  return router;
};
