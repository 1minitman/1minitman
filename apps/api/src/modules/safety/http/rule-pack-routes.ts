import { abuseRulePackRoute } from '@1minitman/contracts/routes';
import { cacheFor } from '../../../platform/http/cache';
import type { MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { matchesIfNoneMatch } from '../../translations/domain/catalogue';
import { packEtag } from '../domain/rule-pack';
import type { RulePackSource } from '../infrastructure/rule-pack-store';

export interface RulePackRoutesDeps {
  guards: MemberGuards;
  pack?: RulePackSource;
}

/**
 * `GET /v1/abuse-rules/pack` (MOD-09-API-02b, P-0489; GAP-MOD09-12): the client rule pack with an
 * ETag from its version, 304 for a matching `If-None-Match`. The pack is the same for every
 * member but sits behind sign-in, so caches keep it private, for a minute, then ask with the tag.
 * The default member rate limit applies (the contract names no policy of its own).
 */
const CACHE_CONTROL = 'private, max-age=60';

export const mountRulePackRoutes = (router: Router, deps: RulePackRoutesDeps): Router => {
  router.on('GET', '/abuse-rules/pack', deps.guards.requireMember());
  router.openapi(abuseRulePackRoute, async (c) => {
    if (!deps.pack) throw new ProblemError('dependency_unavailable');
    const pack = await deps.pack.pack();
    const etag = packEtag(pack);
    c.header('ETag', etag);
    cacheFor(c, CACHE_CONTROL);
    if (matchesIfNoneMatch(c.req.header('if-none-match'), etag)) return c.body(null, 304);
    return c.json(pack as never, 200);
  });
  return router;
};
