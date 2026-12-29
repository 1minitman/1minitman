import {
  introDecisionRoute,
  introMessageRoute,
  introOpenRoute,
  introSkipRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { rateLimit, type RateLimits } from '../../../platform/rate-limit';
import type { IntroService } from '../infrastructure/intro-store';

// `/v1` intro open and message (MOD-08-API-03, P-0446, TRX-247), the decision and the skip
// (MOD-08-API-04, P-0448, TRX-258; plan §4.1). Active and restricted
// members reach the handlers; opening checks the `new_conversations` restriction itself. The
// message route carries the `messages.user` rate limit (rule 21).

export interface IntroRoutesDeps {
  guards: MemberGuards;
  rateLimits: RateLimits;
  /** P-1172 (TRX-946): an optional `Idempotency-Key` on the writes a member may tap again. */
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): the routes answer 503. */
  intros?: IntroService;
}

/** The primary language of `Accept-Language` for the abuse rules' locale, else English. */
export const requestLanguage = (header: string | undefined): string =>
  header?.split(',')[0]?.split(';')[0]?.trim().split('-')[0]?.toLowerCase() || 'en';

export const mountIntroRoutes = (router: Router, deps: IntroRoutesDeps): Router => {
  const need = () => {
    if (!deps.intros) throw new ProblemError('dependency_unavailable');
    return deps.intros;
  };
  const member = deps.guards.requireMember();
  // P-1172 (TRX-946): after the guard, so a refused session never spends the key; before the rate
  // limit, so a replay of a stored answer does not count against it.
  const replay = idempotent(deps.idempotency, { required: false });
  router.on('POST', ['/intros/:id/decision', '/intros/:id/skip'], member, replay);
  // TRX-267 (P-0472): opening was unlimited.
  router.on('POST', '/intros/:id/open', member, rateLimit(deps.rateLimits, 'chat.actions'));
  router.on(
    'POST',
    '/intros/:id/message',
    member,
    replay,
    rateLimit(deps.rateLimits, 'messages.user'),
  );

  router.openapi(introOpenRoute, async (c) =>
    c.json((await need().open(currentMember(c).memberId, c.req.valid('param').id)) as never, 200),
  );
  router.openapi(introMessageRoute, async (c) =>
    c.json(
      (await need().message(
        currentMember(c).memberId,
        c.req.valid('param').id,
        c.req.valid('json'),
        requestLanguage(c.req.header('accept-language')),
      )) as never,
      200,
    ),
  );
  router.openapi(introDecisionRoute, async (c) =>
    c.json(
      (await need().decide(
        currentMember(c).memberId,
        c.req.valid('param').id,
        c.req.valid('json').decision,
      )) as never,
      200,
    ),
  );
  router.openapi(introSkipRoute, async (c) =>
    c.json((await need().skip(currentMember(c).memberId, c.req.valid('param').id)) as never, 200),
  );
  return router;
};
