import { emailStartRoute, emailVerifyRoute } from '@1minitman/contracts/routes';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { clientIp, rateLimit, type RateLimits } from '../../../platform/rate-limit';
import { detailsOf } from './sign-in-routes';
import { answerTokens, clientKindOf, webMode, type WebSessionOptions } from './web-session';
import type { EmailSignup } from '../application/email-signup';
import { OTP_VERIFY_IP_POLICY } from '../domain/otp';

/** What the sign-up routes need; without `signup` both answer 503. */
export interface SignupRoutesDeps {
  rateLimits: RateLimits;
  signup?: EmailSignup;
  /** The web app's cookie session: in web mode the onboarding session's refresh token is a cookie. */
  web?: WebSessionOptions;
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

  // P-1051 (TRX-827): code checks per address, beside the per-address count of wrong codes.
  router.use(emailVerifyRoute.getRoutingPath(), rateLimit(deps.rateLimits, OTP_VERIFY_IP_POLICY));
  router.openapi(emailVerifyRoute, async (c) => {
    const web = webMode(c, deps.web);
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
      clientKind: clientKindOf(web),
      details: detailsOf(c, body.device),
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
        tokens: answerTokens(c, web, result.tokens),
      },
      200,
    );
  });
  return router;
};
