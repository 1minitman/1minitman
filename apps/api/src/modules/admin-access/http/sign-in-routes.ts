import type { Environment } from '@1minitman/contracts';
import {
  ADMIN_LOGIN_POLICY,
  adminPasswordSignInRoute,
  adminRecoverySignInRoute,
  adminInviteAcceptRoute,
  adminPasskeyRegisterOptionsRoute,
  adminPasskeyRegisterVerifyRoute,
  adminSignOutRoute,
  adminWebAuthnSignInOptionsRoute,
  adminWebAuthnSignInVerifyRoute,
  adminTotpSignInRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { adminEdgeCountry } from '../../../platform/auth/admin-edge';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import {
  checkRateLimit,
  clientIp,
  failsClosed,
  rateLimitKeys,
  resolveSubject,
  type RateLimits,
} from '../../../platform/rate-limit';
import type { PasskeyEnrolment } from '../application/passkey-enrolment';
import type { Caller, LoginLimiter } from '../application/sign-in-ports';
import type { Refusal, SignIn } from '../application/sign-in';
import {
  clearedSessionCookie,
  clearedSignInCookie,
  readSignInToken,
  sessionCookie,
  signInCookie,
} from '../infrastructure/session-cookie';
import { liveValue, type LiveNumber } from '../../../platform/settings';
import { errorLabel } from '../../../platform/logger';
import { inetOrNull } from '../../../platform/inet';

const USER_AGENT_MAX = 512;

export const callerFrom = (c: Context<AppEnv>): Caller => {
  const ip = clientIp(c);
  // The edge's country (DEC-009 as amended by TRX-185): only the admin edge Worker's own header,
  // set from `request.cf.country` after it drops a client's copy. `CF-IPCountry` is never read
  // here: Cloudflare does not document overwriting one the client sent (GAP-MOD01-58).
  const country = adminEdgeCountry(c);
  return {
    // P-1355: as `inet` takes it (an IPv6 zone id passes `isIP` but not the cast).
    ip: inetOrNull(ip),
    userAgent: c.req.header('user-agent')?.slice(0, USER_AGENT_MAX) ?? null,
    requestId: c.get('requestId'),
    ...(country ? { country } : {}),
  };
};

/** `admin.login` for the typed e-mail and this address (`account_ip`), failures only. */
export const loginLimiter = (rateLimits: RateLimits, c: Context<AppEnv>): LoginLimiter => {
  const policy = rateLimits.policies.get(ADMIN_LOGIN_POLICY);
  const subjectOf = (email: string) => {
    // A missing or inactive row would leave sign-in without a limit: refuse (review of #64).
    if (!policy?.isActive) {
      c.get('logger').error('admin.login is missing or inactive; refusing sign-in', {
        policy: ADMIN_LOGIN_POLICY,
      });
      throw new ProblemError('dependency_unavailable');
    }
    const subject = resolveSubject(policy, c, email);
    if (subject === undefined) throw new Error(`${ADMIN_LOGIN_POLICY} has no subject`);
    return subject;
  };
  return {
    subject: subjectOf,
    async lockedFor(email) {
      // A missing or inactive row would leave sign-in without a limit: refuse instead.
      if (!policy?.isActive) {
        c.get('logger').error('admin.login is missing or inactive; refusing sign-in', {
          policy: ADMIN_LOGIN_POLICY,
        });
        throw new ProblemError('dependency_unavailable');
      }
      try {
        return await rateLimits.limiter.lockRemaining(
          rateLimitKeys(policy.key, subjectOf(email)).lock,
        );
      } catch (error) {
        if (failsClosed(policy)) throw new ProblemError('dependency_unavailable');
        c.get('logger').warn('lockout check unavailable, allowing (fail open)', {
          policy: policy.key,
          error: errorLabel(error),
        });
        return 0;
      }
    },
    async fail(email) {
      if (!policy?.isActive) return { outcome: 'unavailable' };
      const subject = subjectOf(email);
      let check = await checkRateLimit(rateLimits, policy.key, subject, c.get('logger'));
      // The limiter locks on the hit after the last allowed one; rule 10 locks on the tenth
      // failure itself, so the failure that uses the last allowance starts the lockout.
      if (check.outcome === 'allowed' && check.remaining === 0 && policy.lockoutSeconds) {
        check = await checkRateLimit(rateLimits, policy.key, subject, c.get('logger'));
      }
      switch (check.outcome) {
        case 'skipped':
          return { outcome: 'unavailable' };
        case 'allowed':
          return { outcome: 'allowed', remaining: check.remaining };
        case 'limited':
        case 'locked':
          return { outcome: check.outcome, retryAfterSeconds: check.retryAfterSeconds };
        case 'unavailable':
          return check.refuse ? { outcome: 'unavailable' } : { outcome: 'allowed', remaining: 0 };
      }
    },
  };
};

export interface SignInRoutesDeps {
  /** `Idempotency-Key` on the two passkey registration writes (TRX-012). */
  idempotency: IdempotencyStore;
  appEnv: Environment;
  guards: AdminGuards;
  rateLimits: RateLimits;
  signIn: (limiter: LoginLimiter) => SignIn;
  /** A number or a getter (P-1003: `admin.pending_signin_seconds`). */
  pendingSeconds: LiveNumber;
  signOut: (input: { caller: Caller; adminId: string; sessionId: string }) => Promise<void>;
  passkeyEnrolment: Pick<PasskeyEnrolment, 'options' | 'verify'>;
}

const refuse = (refusal: Refusal): never => {
  throw new ProblemError(refusal.code, refusal.details as ProblemDetails | undefined);
};

/** Sign-in and sign-out on the admin surface (MOD-01-API-04b). */
export const mountSignInRoutes = (router: Router, deps: SignInRoutesDeps): Router => {
  const useCase = (c: Context<AppEnv>) => deps.signIn(loginLimiter(deps.rateLimits, c));

  router.openapi(adminPasswordSignInRoute, async (c) => {
    const body = c.req.valid('json');
    const result = await useCase(c).password(body.email, body.password, callerFrom(c));
    if (!result.ok) return refuse(result);
    c.header(
      'Set-Cookie',
      signInCookie(deps.appEnv, result.pendingToken, liveValue(deps.pendingSeconds)),
    );
    return c.json(
      {
        factors: result.factors,
        expires_at: result.expiresAt.toISOString(),
        passkeys_enabled: result.passkeysEnabled,
        recovery_codes_enabled: result.recoveryCodesEnabled,
      },
      200,
    );
  });

  const finish = (c: Context<AppEnv>, result: Awaited<ReturnType<SignIn['totp']>>) => {
    if (!result.ok) return refuse(result);
    c.header(
      'Set-Cookie',
      sessionCookie(deps.appEnv, result.session.token, result.session.expiresAt),
    );
    c.header('Set-Cookie', clearedSignInCookie(deps.appEnv), { append: true });
    return c.body(null, 204);
  };

  router.openapi(adminTotpSignInRoute, async (c) => {
    const body = c.req.valid('json');
    const token = readSignInToken(deps.appEnv, c.req.header('cookie') ?? null);
    return finish(c, await useCase(c).totp(token, body.factor_id, body.code, callerFrom(c)));
  });

  router.openapi(adminRecoverySignInRoute, async (c) => {
    const body = c.req.valid('json');
    const token = readSignInToken(deps.appEnv, c.req.header('cookie') ?? null);
    return finish(c, await useCase(c).recoveryCode(token, body.code, callerFrom(c)));
  });

  router.openapi(adminWebAuthnSignInOptionsRoute, async (c) => {
    const token = readSignInToken(deps.appEnv, c.req.header('cookie') ?? null);
    const result = await useCase(c).passkeyOptions(token, callerFrom(c));
    if (!result.ok) return refuse(result);
    return c.json(result.options as { challenge: string }, 200);
  });

  router.openapi(adminWebAuthnSignInVerifyRoute, async (c) => {
    const body = c.req.valid('json');
    const token = readSignInToken(deps.appEnv, c.req.header('cookie') ?? null);
    return finish(c, await useCase(c).passkey(token, body, callerFrom(c)));
  });

  router.use(adminPasskeyRegisterOptionsRoute.path, deps.guards.requireAdminSession());
  router.use(adminPasskeyRegisterOptionsRoute.path, idempotent(deps.idempotency));
  router.openapi(adminPasskeyRegisterOptionsRoute, async (c) => {
    const admin = currentAdmin(c);
    const result = await deps.passkeyEnrolment.options(
      admin.adminId,
      admin.sessionId,
      c.req.valid('json').label,
    );
    if (!result.ok) return refuse(result);
    return c.json(result.options as { challenge: string }, 200);
  });

  router.use(adminPasskeyRegisterVerifyRoute.path, deps.guards.requireAdminSession());
  router.use(adminPasskeyRegisterVerifyRoute.path, idempotent(deps.idempotency));
  router.openapi(adminPasskeyRegisterVerifyRoute, async (c) => {
    const admin = currentAdmin(c);
    const result = await deps.passkeyEnrolment.verify(
      admin.adminId,
      admin.sessionId,
      c.req.valid('json'),
      callerFrom(c),
    );
    if (!result.ok) return refuse(result);
    return c.json(result.factor, 201);
  });

  router.openapi(adminInviteAcceptRoute, async (c) => {
    const { token } = c.req.valid('param');
    const result = await useCase(c).acceptInvite(token, callerFrom(c));
    if (!result.ok) return refuse(result);
    c.header(
      'Set-Cookie',
      sessionCookie(deps.appEnv, result.session.token, result.session.expiresAt),
    );
    return c.body(null, 204);
  });

  router.use(adminSignOutRoute.path, deps.guards.requireAdminSession());
  router.openapi(adminSignOutRoute, async (c) => {
    const admin = currentAdmin(c);
    await deps.signOut({
      caller: callerFrom(c),
      adminId: admin.adminId,
      sessionId: admin.sessionId,
    });
    c.header('Set-Cookie', clearedSessionCookie(deps.appEnv));
    return c.body(null, 204);
  });

  return router;
};
