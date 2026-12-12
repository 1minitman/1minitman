import {
  conversationMediaRoute,
  conversationsListRoute,
  conversationsSearchRoute,
  conversationThreadRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { ChatReads } from '../application/chat';

// D8, D9 and D10 reads (MOD-08-API-05, P-0449). The list and the search are mounted now (a photo
// without a signer is simply absent); the thread and the media need signed attachment URLs, so they
// stay docs-only and their mount is called once #400's signer is wired.

export interface ChatRoutesDeps {
  guards: MemberGuards;
  /** Absent (documents, tests of other modules): the routes answer 503. */
  chat?: ChatReads;
}

const need = (deps: ChatRoutesDeps) => {
  if (!deps.chat) throw new ProblemError('dependency_unavailable');
  return deps.chat;
};

/** `GET /v1/conversations` and `GET /v1/conversations/search`. */
export const mountChatListRoutes = (router: Router, deps: ChatRoutesDeps): Router => {
  const member = deps.guards.requireMember();
  router.on('GET', ['/conversations', '/conversations/search'], member);
  router.openapi(conversationsListRoute, async (c) =>
    c.json(
      (await need(deps).list(currentMember(c).memberId, c.req.valid('query').cursor)) as never,
      200,
    ),
  );
  router.openapi(conversationsSearchRoute, async (c) =>
    c.json(
      (await need(deps).search(currentMember(c).memberId, c.req.valid('query'))) as never,
      200,
    ),
  );
  return router;
};

/** `GET /v1/conversations/{id}/messages` and `/media`: mounted once the signer is wired. */
export const mountChatThreadRoutes = (router: Router, deps: ChatRoutesDeps): Router => {
  const member = deps.guards.requireMember();
  router.on('GET', ['/conversations/:id/messages', '/conversations/:id/media'], member);
  router.openapi(conversationThreadRoute, async (c) =>
    c.json(
      (await need(deps).thread(
        currentMember(c).memberId,
        c.req.valid('param').id,
        c.req.valid('query').before,
      )) as never,
      200,
    ),
  );
  router.openapi(conversationMediaRoute, async (c) =>
    c.json(
      (await need(deps).media(
        currentMember(c).memberId,
        c.req.valid('param').id,
        c.req.valid('query').cursor,
      )) as never,
      200,
    ),
  );
  return router;
};
