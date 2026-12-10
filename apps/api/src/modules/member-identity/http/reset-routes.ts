import {
  passwordResetCompleteRoute,
  passwordResetStartRoute,
  passwordResetVerifyRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { clientIp } from '../../../platform/rate-limit';
import type { PasswordReset } from '../application/password-reset';
import { refuseWebMode } from './web-session';

/** Without the reset service (no database or Redis), every route answers 503. */
export interface ResetRoutesDeps {
  reset?: PasswordReset;
}

const need = (deps: ResetRoutesDeps) => {
  if (!deps.reset) throw new ProblemError('dependency_unavailable');
  return deps.reset;
};

/** A real address only: the edge's `unknown` placeholder is not stored. */
const ipOf = (c: Context<AppEnv>) => {
  const ip = clientIp(c);
  return ip && ip !== 'unknown' ? ip : null;
};

/** `POST /v1/auth/password/reset/{start,verify,complete}` (MOD-03-API-05, R1-R4). */
export const mountResetRoutes = (router: Router, deps: ResetRoutesDeps): Router => {
  router.openapi(passwordResetStartRoute, async (c) => {
    const started = await need(deps).start({ email: c.req.valid('json').email, ip: ipOf(c) });
    return c.json(
      { resend_at: started.resendAt.toISOString(), expires_at: started.expiresAt.toISOString() },
      202,
    );
  });

  router.openapi(passwordResetVerifyRoute, async (c) => {
    const { email, code } = c.req.valid('json');
    const verified = await need(deps).verify({ email, code });
    c.header('Cache-Control', 'no-store');
    return c.json(
      {
        reset_token: verified.resetToken,
        reset_token_expires_at: verified.expiresAt.toISOString(),
      },
      200,
    );
  });

  router.openapi(passwordResetCompleteRoute, async (c) => {
    refuseWebMode(c);
    const body = c.req.valid('json');
    const pair = await need(deps).complete({
      resetToken: body.reset_token,
      newPassword: body.new_password,
      ip: ipOf(c),
    });
    // Tokens are never logged (rule 27) and the answer is not cached on the way.
    c.header('Cache-Control', 'no-store');
    return c.json(
      {
        token_type: 'Bearer' as const,
        access_token: pair.accessToken,
        access_token_expires_at: pair.accessTokenExpiresAt.toISOString(),
        refresh_token: pair.refreshToken,
        refresh_token_expires_at: pair.refreshTokenExpiresAt.toISOString(),
      },
      200,
    );
  });
  return router;
};
