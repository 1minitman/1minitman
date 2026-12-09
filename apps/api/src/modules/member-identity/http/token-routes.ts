import { refreshTokenRoute } from '@1minitman/contracts/routes';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { SessionTokens } from '../infrastructure/token-sessions';

/** What the token routes need; without `tokens` (no signing key) the route answers 503. */
export interface TokenRoutesDeps {
  tokens?: Pick<SessionTokens, 'refresh'>;
}

/** `POST /v1/auth/refresh` (MOD-03-API-02, rule 13). */
export const mountTokenRoutes = (router: Router, deps: TokenRoutesDeps): Router => {
  router.openapi(refreshTokenRoute, async (c) => {
    if (!deps.tokens) throw new ProblemError('dependency_unavailable');
    const result = await deps.tokens.refresh(c.req.valid('json').refresh_token);
    if ('refused' in result) throw new ProblemError(result.refused);
    // Tokens are never logged (rule 27); the answer must not be cached on the way.
    c.header('Cache-Control', 'no-store');
    return c.json(
      {
        token_type: 'Bearer' as const,
        access_token: result.accessToken,
        access_token_expires_at: result.accessTokenExpiresAt.toISOString(),
        refresh_token: result.refreshToken,
        refresh_token_expires_at: result.refreshTokenExpiresAt.toISOString(),
      },
      200,
    );
  });
  return router;
};
