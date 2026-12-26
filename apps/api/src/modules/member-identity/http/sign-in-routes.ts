import {
  deviceStartRoute,
  deviceVerifyRoute,
  passwordLoginRoute,
  reauthRoute,
  reauthStartRoute,
  REAUTH_MEMBER_STATUSES,
  signInAnswerRoute,
  SIGNED_IN_MEMBER_STATUSES,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentMember, type MemberGuards } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { CLIENT_PLATFORM_HEADER } from '../../../platform/observability/observe';
import { clientIp, rateLimit, type RateLimits } from '../../../platform/rate-limit';
import type { CodeSent, MemberSignIn } from '../application/member-sign-in';
import type { SignInOutcome } from '../application/sign-in';
import { deviceDetails } from '../domain/device';
import { OTP_VERIFY_IP_POLICY } from '../domain/otp';
import { answerTokens, clientKindOf, webMode, type WebSessionOptions } from './web-session';

/** Without the sign-in service (no signing key, database or Redis), every route answers 503. */
export interface SignInRoutesDeps {
  guards: MemberGuards;
  rateLimits: RateLimits;
  signIn?: MemberSignIn;
  /** The web app's cookie session: in web mode L1 and L3 set the refresh cookie (MOD-03-API-09). */
  web?: WebSessionOptions;
}

const PLATFORMS = ['ios', 'android', 'web'] as const;

/**
 * The device's model and system version from the request body and its city from the edge,
 * cleaned for display (TRX-182). The city is `edgeCity`, set only where the edge is trusted.
 * Untrusted: shown in N18 and the device list, never used to decide.
 */
export const detailsOf = (
  c: Context<AppEnv>,
  sent: { model?: string; os_version?: string } | undefined,
) => deviceDetails(sent, c.get('edgeCity'));

/** A real address only: the edge's `unknown` placeholder is not stored. */
export const ipOf = (c: Context<AppEnv>) => {
  const ip = clientIp(c);
  return ip && ip !== 'unknown' ? ip : null;
};

/** `X-Client-Platform` names the device's platform (`devices.platform` is required). */
export const platformOf = (c: Context<AppEnv>) => {
  const value = c.req.header(CLIENT_PLATFORM_HEADER);
  const platform = PLATFORMS.find((p) => p === value);
  if (!platform) {
    throw new ProblemError('validation', {
      errors: [
        {
          path: CLIENT_PLATFORM_HEADER,
          code: 'invalid_format',
          message: 'Expected ios, android or web',
        },
      ],
    });
  }
  return platform;
};

type SignedInOutcome = Extract<SignInOutcome, { kind: 'signed_in' }>;

const signedInWith = <T extends object>(tokens: T, outcome: SignedInOutcome) => ({
  status: 'signed_in' as const,
  ...tokens,
  // `deleted` accounts are never found, so it never reaches here.
  account_status: outcome.accountStatus as Exclude<typeof outcome.accountStatus, 'deleted'>,
  onboarding_step: outcome.onboardingStep,
  new_device: outcome.newDevice,
});

/**
 * The signed-in answer (L1, L3, Google and Apple sign-in and link): the token pair, or in web mode
 * the access token with the refresh token set in the cookie (`answerTokens`, MOD-03-API-09).
 * Never cached.
 */
export const answerSignedIn = (
  c: Context<AppEnv>,
  web: WebSessionOptions | undefined,
  outcome: SignedInOutcome,
) => signedInWith(answerTokens(c, web, outcome.tokens), outcome);

export const codeSent = (sent: CodeSent) => ({
  destination_hint: sent.destinationHint,
  resend_at: sent.resendAt.toISOString(),
  expires_at: sent.expiresAt.toISOString(),
});

/** `POST /v1/auth/password/login`, `/device/{start,verify}`, `/reauth{,/start}`, PM6 (API-04). */
export const mountSignInRoutes = (router: Router, deps: SignInRoutesDeps): Router => {
  const need = () => {
    if (!deps.signIn) throw new ProblemError('dependency_unavailable');
    return deps.signIn;
  };
  // Re-auth also takes a suspended or banned member, whose limited session keeps the data export
  // (TRX-005), an M+ route; nothing else opens for them (GAP-MOD03-113, P-0727).
  const reauthMember = deps.guards.requireMember({ allow: REAUTH_MEMBER_STATUSES });
  // PM6 takes every status that can sign in, so a suspended member can still lock out an
  // intruder; a sign-up session has no other device to answer for (GAP-MOD03-62).
  const signInAnswerer = deps.guards.requireMember({
    allow: SIGNED_IN_MEMBER_STATUSES,
  });

  // `login.ip`: 50 sign-ins per 15 minutes from an address (rule 8). The account pause is counted
  // on wrong passwords only, by the lockout service.
  router.on('POST', '/auth/password/login', rateLimit(deps.rateLimits, 'login.ip'));
  router.openapi(passwordLoginRoute, async (c) => {
    const body = c.req.valid('json');
    // Web mode on a server without the cookie settings answers 503 before anything is checked.
    const web = webMode(c, deps.web);
    const outcome = await need().login({
      email: body.email,
      password: body.password,
      deviceId: body.device_id,
      integrityToken: body.integrity_token ?? null,
      platform: platformOf(c),
      appVersion: null,
      ip: ipOf(c),
      clientKind: clientKindOf(web),
      details: detailsOf(c, body.device),
    });
    // Tokens are never logged (rule 27) and the answer is not cached on the way.
    c.header('Cache-Control', 'no-store');
    if (outcome.kind === 'signed_in') return c.json(answerSignedIn(c, web, outcome), 200);
    return c.json(
      {
        status: 'device_confirmation_required' as const,
        pending_token: outcome.pendingToken,
        pending_token_expires_at: outcome.expiresAt.toISOString(),
        channels: outcome.channels,
      },
      200,
    );
  });

  router.openapi(deviceStartRoute, async (c) => {
    const body = c.req.valid('json');
    const sent = await need().deviceStart({
      pendingToken: body.pending_token,
      channel: body.channel,
      ip: ipOf(c),
    });
    return c.json(codeSent(sent), 202);
  });

  // P-1051 (TRX-827): code checks per address, beside the per-number and per-address locks.
  router.on('POST', '/auth/device/verify', rateLimit(deps.rateLimits, OTP_VERIFY_IP_POLICY));
  router.openapi(deviceVerifyRoute, async (c) => {
    const body = c.req.valid('json');
    const web = webMode(c, deps.web);
    const outcome = await need().deviceVerify({
      pendingToken: body.pending_token,
      code: body.code,
    });
    // The device just confirmed (TRX-197), on this answer only: L4 names it.
    return c.json({ ...answerSignedIn(c, web, outcome), device: outcome.device }, 200);
  });

  router.on('POST', '/auth/reauth/start', reauthMember);
  router.openapi(reauthStartRoute, async (c) => {
    const sent = await need().reauthStart(currentMember(c), ipOf(c));
    return c.json(codeSent(sent), 202);
  });

  router.on('POST', '/auth/reauth', reauthMember);
  router.openapi(reauthRoute, async (c) => {
    await need().reauth(currentMember(c), c.req.valid('json'));
    return c.body(null, 204);
  });

  router.on('POST', '/me/security/sign-ins/:id/answer', signInAnswerer);
  router.openapi(signInAnswerRoute, async (c) => {
    await need().answer(currentMember(c), {
      signInId: c.req.valid('param').id,
      answer: c.req.valid('json').answer,
      ip: ipOf(c),
    });
    return c.body(null, 204);
  });
  return router;
};
