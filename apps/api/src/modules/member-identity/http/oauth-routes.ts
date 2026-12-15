import {
  appleSignInRoute,
  googleSignInRoute,
  oauthLinkRoute,
  oauthLinkStartRoute,
} from '@1minitman/contracts/routes';
import type { OAuthSignInRequest } from '@1minitman/contracts';
import type { Context } from 'hono';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { rateLimit, type RateLimits } from '../../../platform/rate-limit';
import type { OAuthOutcome, OAuthSignIn } from '../application/oauth-sign-in';
import type { SignInOutcome } from '../application/sign-in';
import { answerSignedIn, codeSent, detailsOf, ipOf, platformOf } from './sign-in-routes';
import { clientKindOf, webMode, type WebSessionOptions } from './web-session';

/** Without the service (no signing key, database or Redis), every route answers 503. */
export interface OAuthRoutesDeps {
  rateLimits: RateLimits;
  oauth?: OAuthSignIn;
  /** The web app's cookie session: in web mode a session's refresh token goes in the cookie. */
  web?: WebSessionOptions;
}

type Session = Extract<
  SignInOutcome,
  { kind: 'signed_in' } | { kind: 'device_confirmation_required' }
>;

const session = (c: Context<AppEnv>, web: WebSessionOptions | undefined, outcome: Session) =>
  outcome.kind === 'signed_in'
    ? answerSignedIn(c, web, outcome)
    : {
        status: 'device_confirmation_required' as const,
        pending_token: outcome.pendingToken,
        pending_token_expires_at: outcome.expiresAt.toISOString(),
        channels: outcome.channels,
      };

const body = (c: Context<AppEnv>, web: WebSessionOptions | undefined, outcome: OAuthOutcome) => {
  switch (outcome.kind) {
    case 'link_required':
      return {
        status: 'link_required' as const,
        link_token: outcome.linkToken,
        link_token_expires_at: outcome.expiresAt.toISOString(),
        email_hint: outcome.emailHint,
        proofs: outcome.proofs,
      };
    case 'not_linked':
      return { status: 'not_linked' as const };
    case 'account_exists':
      return { status: 'account_exists' as const, session: session(c, web, outcome.session) };
    default:
      return session(c, web, outcome);
  }
};

/** `POST /v1/auth/oauth/google`, `/apple`, `/link/start` and `/link` (MOD-03-API-06a). */
export const mountOAuthRoutes = (router: Router, deps: OAuthRoutesDeps): Router => {
  const need = () => {
    if (!deps.oauth) throw new ProblemError('dependency_unavailable');
    return deps.oauth;
  };

  const signIn = async (
    c: Context<AppEnv>,
    provider: 'google' | 'apple',
    input: OAuthSignInRequest,
  ) => {
    // Before any work: web mode on a server without the cookie options is 503, nothing spent.
    const web = webMode(c, deps.web);
    const outcome = await need().signIn({
      provider,
      idToken: input.id_token,
      nonce: input.nonce,
      intent: input.intent,
      deviceId: input.device_id,
      integrityToken: input.integrity_token ?? null,
      platform: platformOf(c),
      locale: input.locale ?? null,
      name: input.name ?? null,
      ip: ipOf(c),
      clientKind: clientKindOf(web),
      details: detailsOf(c, input.device),
    });
    // Tokens are never logged (rule 27) and the answer is not cached on the way.
    c.header('Cache-Control', 'no-store');
    return body(c, web, outcome);
  };

  // `login.ip`: 50 sign-ins per 15 minutes from an address (rule 8), as L1.
  router.on('POST', '/auth/oauth/google', rateLimit(deps.rateLimits, 'login.ip'));
  router.openapi(googleSignInRoute, async (c) =>
    c.json(await signIn(c, 'google', c.req.valid('json')), 200),
  );
  router.on('POST', '/auth/oauth/apple', rateLimit(deps.rateLimits, 'login.ip'));
  router.openapi(appleSignInRoute, async (c) =>
    c.json(await signIn(c, 'apple', c.req.valid('json')), 200),
  );

  router.openapi(oauthLinkStartRoute, async (c) => {
    const sent = await need().linkStart({
      linkToken: c.req.valid('json').link_token,
      ip: ipOf(c),
    });
    return c.json(codeSent(sent), 202);
  });

  router.on('POST', '/auth/oauth/link', rateLimit(deps.rateLimits, 'login.ip'));
  router.openapi(oauthLinkRoute, async (c) => {
    const web = webMode(c, deps.web);
    const input = c.req.valid('json');
    const outcome = await need().link({
      linkToken: input.link_token,
      proof: 'password' in input ? { password: input.password } : { code: input.code },
      ip: ipOf(c),
    });
    c.header('Cache-Control', 'no-store');
    return c.json(session(c, web, outcome), 200);
  });
  return router;
};
