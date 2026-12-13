import { messageSendRoute } from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { MessageSender } from '../application/send';
import { requestLanguage } from './intro-routes';

// `POST /v1/conversations/{id}/messages` (MOD-08-API-06, P-0450). The rate limits are counted in
// the service, so a refusal leaves its ES6 failure row (rule 15).

export interface SendRoutesDeps {
  guards: MemberGuards;
  /** Absent (documents, tests of other modules): the route answers 503. */
  sender?: MessageSender;
}

export const mountSendRoutes = (router: Router, deps: SendRoutesDeps): Router => {
  router.on('POST', '/conversations/:id/messages', deps.guards.requireMember());
  router.openapi(messageSendRoute, async (c) => {
    if (!deps.sender) throw new ProblemError('dependency_unavailable');
    return c.json(
      (await deps.sender.send(
        currentMember(c).memberId,
        c.req.valid('param').id,
        c.req.valid('json'),
        requestLanguage(c.req.header('accept-language')),
      )) as never,
      200,
    );
  });
  return router;
};
