import {
  passwordResetCompleteRoute,
  passwordResetStartRoute,
  passwordResetVerifyRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { clientIp, rateLimit, type RateLimits } from '../../../platform/rate-limit';
import type { PasswordReset } from '../application/password-reset';
import { OTP_VERIFY_IP_POLICY } from '../domain/otp';
import { answerTokens, clientKindOf, webMode, type WebSessionOptions } from './web-session';

/** Without the reset service (no database or Redis), every route answers 503. */
export interface ResetRoutesDeps {
  reset?: PasswordReset;
  /**
   * P-1049 (TRX-825): the start's per-address and total caps; P-1051 (TRX-827): the verify's
   * per-address cap. Absent (unit tests), uncapped.
   */
  rateLimits?: RateLimits;
  /** The web app's cookie session: in web mode the new session's refresh token is a cookie. */
  web?: WebSessionOptions;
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
  if (deps.rateLimits) {
    router.on(
      'POST',
      '/auth/password/reset/start',
      rateLimit(deps.rateLimits, 'reset.start.ip'),
      rateLimit(deps.rateLimits, 'reset.start.global'),
    );
    // P-1051 (TRX-827): code checks per address, beside the per-address count of wrong codes.
    router.on(
      'POST',
      '/auth/password/reset/verify',
      rateLimit(deps.rateLimits, OTP_VERIFY_IP_POLICY),
    );
  }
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
    const web = webMode(c, deps.web);
    const body = c.req.valid('json');
    const pair = await need(deps).complete({
      resetToken: body.reset_token,
      newPassword: body.new_password,
      ip: ipOf(c),
      clientKind: clientKindOf(web),
    });
    // Tokens are never logged (rule 27); `answerTokens` marks the answer no-store.
    return c.json(answerTokens(c, web, pair), 200);
  });
  return router;
};
