import { phoneStartRoute, phoneVerifyRoute } from '@1minitman/contracts/routes';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { rateLimit, type RateLimits } from '../../../platform/rate-limit';
import type { PhoneSignIn } from '../application/phone-sign-in';
import { OTP_VERIFY_IP_POLICY } from '../domain/otp';
import { answerSignedIn, codeSent, detailsOf, ipOf, platformOf } from './sign-in-routes';
import { clientKindOf, webMode, type WebSessionOptions } from './web-session';

/** Without the service, or until SMS codes can be sent (GAP-MOD03-36), both routes answer 503. */
export interface PhoneSignInRoutesDeps {
  rateLimits: RateLimits;
  phone?: PhoneSignIn;
  /** The web app's cookie session: in web mode verify sets the refresh cookie (P-0211). */
  web?: WebSessionOptions;
}

/** `POST /v1/auth/phone/start`, `/verify` (P1; MOD-03-API-07). */
export const mountPhoneSignInRoutes = (router: Router, deps: PhoneSignInRoutesDeps): Router => {
  const need = () => {
    if (!deps.phone) throw new ProblemError('dependency_unavailable');
    return deps.phone;
  };

  // GAP-MOD03-37: 20 starts an hour per address, on top of the per-number `otp.send`.
  router.on('POST', '/auth/phone/start', rateLimit(deps.rateLimits, 'otp.phone_start.ip'));
  router.openapi(phoneStartRoute, async (c) => {
    const body = c.req.valid('json');
    const sent = await need().start({
      e164: body.e164,
      deviceId: body.device_id,
      integrityToken: body.integrity_token ?? null,
      platform: platformOf(c),
      ip: ipOf(c),
    });
    return c.json({ ...codeSent(sent), challenge_id: sent.challengeId }, 202);
  });

  // P-1051 (TRX-827): code checks per address, beside the per-number lock.
  router.on('POST', '/auth/phone/verify', rateLimit(deps.rateLimits, OTP_VERIFY_IP_POLICY));
  router.openapi(phoneVerifyRoute, async (c) => {
    const web = webMode(c, deps.web);
    const body = c.req.valid('json');
    const outcome = await need().verify({
      challengeId: body.challenge_id,
      code: body.code,
      deviceId: body.device_id,
      integrityToken: body.integrity_token ?? null,
      platform: platformOf(c),
      appVersion: null,
      ip: ipOf(c),
      clientKind: clientKindOf(web),
      details: detailsOf(c, body.device),
    });
    // The code proved the device (GAP-MOD03-38): `signInMember` never asks again.
    if (outcome.kind !== 'signed_in') throw new Error('phone sign-in left a device to confirm');
    c.header('Cache-Control', 'no-store');
    return c.json(answerSignedIn(c, web, outcome), 200);
  });

  return router;
};
