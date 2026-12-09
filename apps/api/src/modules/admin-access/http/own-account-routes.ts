import {
  adminFactorRemoveRoute,
  adminPasswordSetRoute,
  adminRecoveryCodesRoute,
  adminTotpConfirmRoute,
  adminTotpStartRoute,
} from '@1minitman/contracts/routes';
import type { ProblemCode } from '@1minitman/contracts';
import type { Context } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import type { OwnAccount } from '../application/own-account';
import { callerFrom } from './sign-in-routes';

// The signed-in admin's own account (MOD-01-API-04d). Answers that carry a secret are not cached.

const refuse = (refusal: { code: ProblemCode; details?: unknown }): never => {
  throw new ProblemError(refusal.code, refusal.details as ProblemDetails | undefined);
};

const who = (c: Context<AppEnv>) => {
  const admin = currentAdmin(c);
  return { adminId: admin.adminId, sessionId: admin.sessionId };
};

export const mountOwnAccountRoutes = (
  router: Router,
  deps: { guards: AdminGuards; ownAccount: OwnAccount; idempotency: IdempotencyStore },
): Router => {
  const { ownAccount } = deps;
  for (const path of [
    adminPasswordSetRoute.path,
    adminTotpStartRoute.path,
    adminTotpConfirmRoute.path,
    '/me/mfa/:factor_id',
    adminRecoveryCodesRoute.path,
  ]) {
    router.use(path, deps.guards.requireAdminSession());
  }
  // Every own-account write takes an `Idempotency-Key`, after the session guard (TRX-012,
  // GAP-MOD01-19 d). A step-up refusal is not kept, so the same key works after step-up.
  router.use('/me/mfa/:factor_id', idempotent(deps.idempotency));
  // These two carry a secret in the request (the new password, a one-time code): the body is
  // left out of the stored fingerprint, so nothing derived from it is kept (review of #113).
  for (const path of [adminPasswordSetRoute.path, adminTotpConfirmRoute.path]) {
    router.use(path, idempotent(deps.idempotency, { fingerprintBody: false }));
  }
  // These two answer with a secret shown once: the key is spent, the answer is never stored.
  for (const path of [adminTotpStartRoute.path, adminRecoveryCodesRoute.path]) {
    router.use(path, idempotent(deps.idempotency, { keepBody: false }));
  }

  router.openapi(adminPasswordSetRoute, async (c) => {
    const { adminId, sessionId } = who(c);
    const result = await ownAccount.setPassword(
      adminId,
      sessionId,
      c.req.valid('json').password,
      callerFrom(c),
    );
    if (!result.ok) return refuse(result);
    return c.body(null, 204);
  });

  router.openapi(adminTotpStartRoute, async (c) => {
    const { adminId, sessionId } = who(c);
    const result = await ownAccount.startTotp(adminId, sessionId, c.req.valid('json').label);
    if (!result.ok) return refuse(result);
    c.header('Cache-Control', 'no-store');
    return c.json(
      { factor_id: result.factorId, secret: result.secret, otpauth_uri: result.uri },
      200,
    );
  });

  router.openapi(adminTotpConfirmRoute, async (c) => {
    const { adminId, sessionId } = who(c);
    const body = c.req.valid('json');
    const result = await ownAccount.confirmTotp(
      adminId,
      sessionId,
      body.factor_id,
      body.code,
      callerFrom(c),
    );
    if (!result.ok) return refuse(result);
    return c.json(result.factor, 201);
  });

  router.openapi(adminFactorRemoveRoute, async (c) => {
    const { adminId, sessionId } = who(c);
    const result = await ownAccount.removeFactor(
      adminId,
      sessionId,
      c.req.valid('param').factor_id,
      callerFrom(c),
    );
    if (!result.ok) return refuse(result);
    return c.body(null, 204);
  });

  router.openapi(adminRecoveryCodesRoute, async (c) => {
    const { adminId, sessionId } = who(c);
    const result = await ownAccount.regenerateRecoveryCodes(adminId, sessionId, callerFrom(c));
    if (!result.ok) return refuse(result);
    c.header('Cache-Control', 'no-store');
    return c.json({ codes: result.codes }, 200);
  });

  return router;
};
