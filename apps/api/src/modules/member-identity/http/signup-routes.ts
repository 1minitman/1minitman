import { emailStartRoute, emailVerifyRoute } from '@1minitman/contracts/routes';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { clientIp, rateLimit, type RateLimits } from '../../../platform/rate-limit';
import { refuseWebMode } from './web-session';
import type { EmailSignup } from '../application/email-signup';

/** What the sign-up routes need; without `signup` both answer 503. */
export interface SignupRoutesDeps {
  rateLimits: RateLimits;
  signup?: EmailSignup;
}

/** The `signup.ip` policy (rule 9): every `email/start` counts for the caller's address. */
export const SIGNUP_IP_POLICY = 'signup.ip';

const iso = (date: Date) => date.toISOString();

/** `POST /v1/auth/email/start` and `/verify` (MOD-03-API-03a). */
export const mountSignupRoutes = (router: Router, deps: SignupRoutesDeps): Router => {
  router.use(emailStartRoute.getRoutingPath(), rateLimit(deps.rateLimits, SIGNUP_IP_POLICY));

  router.openapi(emailStartRoute, async (c) => {
    if (!deps.signup) throw new ProblemError('dependency_unavailable');
    const body = c.req.valid('json');
    const sent = await deps.signup.start({
      email: body.email,
      deviceId: body.device_id,
      integrityToken: body.integrity_token ?? null,
      locale: body.locale,
      platform: c.req.valid('header')['x-client-platform'],
      ip: clientIp(c),
    });
    return c.json({ resend_at: iso(sent.resendAt), expires_at: iso(sent.expiresAt) }, 202);
  });

  router.openapi(emailVerifyRoute, async (c) => {
    refuseWebMode(c);
    if (!deps.signup) throw new ProblemError('dependency_unavailable');
    const body = c.req.valid('json');
    const result = await deps.signup.verify({
      email: body.email,
      code: body.code,
      deviceId: body.device_id,
      integrityToken: body.integrity_token ?? null,
      locale: body.locale,
      platform: c.req.valid('header')['x-client-platform'],
      ip: clientIp(c),
    });
    // Tokens are never logged (rule 27); the answer must not be cached on the way.
    c.header('Cache-Control', 'no-store');
    if (result.outcome === 'account_exists') {
      return c.json({ outcome: 'account_exists' as const }, 200);
    }
    return c.json(
      {
        outcome: 'onboarding' as const,
        onboarding_step: result.onboardingStep,
        tokens: {
          token_type: 'Bearer' as const,
          access_token: result.tokens.accessToken,
          access_token_expires_at: iso(result.tokens.accessTokenExpiresAt),
          refresh_token: result.tokens.refreshToken,
          refresh_token_expires_at: iso(result.tokens.refreshTokenExpiresAt),
        },
      },
      200,
    );
  });
  return router;
};
