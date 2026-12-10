import { refreshTokenRoute } from '@1minitman/contracts/routes';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { SessionTokens } from '../infrastructure/token-sessions';
import {
  answerTokens,
  presentedCookie,
  refuseTokens,
  webMode,
  type WebSessionOptions,
} from './web-session';

/** What the token routes need; without `tokens` (no signing key) the route answers 503. */
export interface TokenRoutesDeps {
  tokens?: Pick<SessionTokens, 'refresh'>;
  /** The web app's cookie session (MOD-03-API-09); without it web mode answers 503. */
  web?: WebSessionOptions;
}

/** `POST /v1/auth/refresh` (MOD-03-API-02, rule 13; web mode MOD-03-API-09, rule 28). */
export const mountTokenRoutes = (router: Router, deps: TokenRoutesDeps): Router => {
  router.openapi(refreshTokenRoute, async (c) => {
    if (!deps.tokens) throw new ProblemError('dependency_unavailable');
    const web = webMode(c, deps.web);
    // Tokens are never logged (rule 27). The app sends its token in the body; the web app's is
    // read from its cookie.
    const presented = c.req.valid('json').refresh_token ?? presentedCookie(c, web);
    if (presented === undefined) return refuseTokens(c, web, 'unauthenticated') as never;
    const result = await deps.tokens.refresh(presented);
    if ('refused' in result) return refuseTokens(c, web, result.refused) as never;
    return c.json(answerTokens(c, web, result), 200);
  });
  return router;
};
