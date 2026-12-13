import { maskEmail, type Environment, type ProblemCode } from '@1minitman/contracts';
import {
  adminKeepAliveRoute,
  adminLoginAttemptsListRoute,
  adminOwnSessionRevokeRoute,
  adminOwnSessionsRevokeOthersRoute,
  adminOwnSessionsRoute,
  adminStepUpOptionsRoute,
  adminStepUpRoute,
  adminSessionRevokeRoute,
  adminSessionsListRoute,
  adminSessionsRevokeAllRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import type { AppEnv } from '../../../platform/http/context';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { RateLimits } from '../../../platform/rate-limit';
import type { Sessions } from '../application/sessions';
import { clearedSessionCookie } from '../infrastructure/session-cookie';
import { callerFrom, loginLimiter } from './sign-in-routes';

// Step-up, keep-alive and own sessions (MOD-01-API-05, [ADM A03]).

const refuse = (refusal: { code: ProblemCode; details?: unknown }): never => {
  throw new ProblemError(refusal.code, refusal.details as ProblemDetails | undefined);
};

const iso = (date: Date) => date.toISOString();

const sessionItem = (row: {
  id: string;
  createdAt: Date;
  lastSeenAt: Date;
  idleExpiresAt: Date;
  expiresAt: Date;
  factorKind: 'totp' | 'webauthn' | null;
  factorLabel: string | null;
  ip: string | null;
  ipCountry: string | null;
  ipCity: string | null;
  userAgent: string | null;
  status: 'live' | 'idle' | 'expired' | 'revoked';
  revokeReason: string | null;
}) => ({
  id: row.id,
  created_at: iso(row.createdAt),
  last_seen_at: iso(row.lastSeenAt),
  idle_expires_at: iso(row.idleExpiresAt),
  expires_at: iso(row.expiresAt),
  factor:
    row.factorKind && row.factorLabel !== null
      ? { kind: row.factorKind, label: row.factorLabel }
      : null,
  ip: row.ip,
  ip_country: row.ipCountry,
  ip_city: row.ipCity,
  user_agent: row.userAgent,
  status: row.status,
  revoke_reason: row.revokeReason,
});

const authorityOf = (c: Context<AppEnv>, permissionKey: string, reason: string) => {
  const admin = currentAdmin(c);
  return {
    caller: callerFrom(c),
    adminId: admin.adminId,
    sessionId: admin.sessionId,
    permissionKey,
    reason,
  };
};

export const mountSessionRoutes = (
  router: Router,
  deps: {
    appEnv: Environment;
    guards: AdminGuards;
    rateLimits: RateLimits;
    sessions: Sessions;
    idempotency: IdempotencyStore;
  },
): Router => {
  const { sessions } = deps;
  for (const path of [
    adminKeepAliveRoute.path,
    adminStepUpOptionsRoute.path,
    adminStepUpRoute.path,
    adminOwnSessionsRoute.path,
    adminOwnSessionsRevokeOthersRoute.path,
    '/me/sessions/:session_id',
  ]) {
    router.use(path, deps.guards.requireAdminSession());
  }

  router.openapi(adminKeepAliveRoute, async (c) => {
    const result = await sessions.keepAlive(currentAdmin(c).sessionId);
    if (!result.ok) return refuse(result);
    return c.json(
      { idle_expires_at: iso(result.idleExpiresAt), expires_at: iso(result.expiresAt) },
      200,
    );
  });

  router.openapi(adminStepUpOptionsRoute, async (c) => {
    const admin = currentAdmin(c);
    const result = await sessions.stepUpOptions(admin.adminId, admin.sessionId);
    if (!result.ok) return refuse(result);
    return c.json(result.options as { challenge: string }, 200);
  });

  router.openapi(adminStepUpRoute, async (c) => {
    const admin = currentAdmin(c);
    const body = c.req.valid('json');
    const result = await sessions.stepUp(
      { caller: callerFrom(c), adminId: admin.adminId, sessionId: admin.sessionId },
      'webauthn' in body
        ? { webauthn: body.webauthn }
        : { factorId: body.factor_id, code: body.code },
      loginLimiter(deps.rateLimits, c),
    );
    if (!result.ok) return refuse(result);
    return c.json({ reauth_until: iso(result.reauthUntil) }, 200);
  });

  router.openapi(adminOwnSessionsRoute, async (c) => {
    const admin = currentAdmin(c);
    const rows = await sessions.ownSessions(admin.adminId, admin.sessionId);
    return c.json(
      { items: rows.map((row) => ({ ...sessionItem(row), is_current: row.isCurrent })) },
      200,
    );
  });

  // DELETE only: the list is a GET on a different path, with no key.
  router.on('DELETE', '/me/sessions/:session_id', idempotent(deps.idempotency));
  router.openapi(adminOwnSessionRevokeRoute, async (c) => {
    const admin = currentAdmin(c);
    const targetId = c.req.valid('param').session_id;
    const result = await sessions.revokeOwn(
      { caller: callerFrom(c), adminId: admin.adminId, sessionId: admin.sessionId },
      targetId,
    );
    if (!result.ok) return refuse(result);
    // Ending the current session is signing out: the cookie goes too.
    if (targetId === admin.sessionId) c.header('Set-Cookie', clearedSessionCookie(deps.appEnv));
    return c.body(null, 204);
  });

  // TRX-113: the session guard is mounted above; the key as on the own single revoke.
  router.on('POST', adminOwnSessionsRevokeOthersRoute.path, idempotent(deps.idempotency));
  router.openapi(adminOwnSessionsRevokeOthersRoute, async (c) => {
    const admin = currentAdmin(c);
    const result = await sessions.revokeOwnOthers({
      caller: callerFrom(c),
      adminId: admin.adminId,
      sessionId: admin.sessionId,
    });
    return c.json({ revoked: result.revoked }, 200);
  });

  // Other admins' sessions (MOD-01-API-05b, rule 21).
  router.use(adminSessionsListRoute.path, deps.guards.requireAdmin('admins.manage'));
  router.openapi(adminSessionsListRoute, async (c) => {
    const { admin_id: adminId, live, status, ...query } = c.req.valid('query');
    const page = await sessions.listSessions(query, {
      ...(adminId ? { adminId } : {}),
      ...(live === undefined ? {} : { live: live === 'true' }),
      ...(status ? { status } : {}),
    });
    return c.json(
      {
        ...page,
        items: page.items.map((row) => ({
          ...sessionItem(row),
          admin_id: row.adminId,
          admin_display_name: row.adminDisplayName,
          admin_email_masked: maskEmail(row.adminEmail),
        })),
      },
      200,
    );
  });

  // The sign-in log (MOD-01-API-05d, [ADM A03]).
  router.use(adminLoginAttemptsListRoute.path, deps.guards.requireAdmin('audit.read'));
  router.openapi(adminLoginAttemptsListRoute, async (c) => {
    const { success, step, from, to, admin_id: adminId, network, ...query } = c.req.valid('query');
    const page = await sessions.listLoginAttempts(query, {
      ...(adminId ? { adminId } : {}),
      ...(success === undefined ? {} : { success: success === 'true' }),
      ...(step ? { step } : {}),
      ...(from ? { from: new Date(from) } : {}),
      ...(to ? { to: new Date(to) } : {}),
      ...(network ? { network } : {}),
    });
    return c.json(
      {
        ...page,
        items: page.items.map((row) => ({
          id: row.id,
          created_at: iso(row.createdAt),
          admin_id: row.adminId,
          admin_display_name: row.adminDisplayName,
          step: row.step,
          success: row.success,
          failure_reason: row.failureReason,
          ip: row.ip,
          ip_country: row.ipCountry,
          ip_city: row.ipCity,
          user_agent: row.userAgent,
        })),
      },
      200,
    );
  });

  // The guard first, then the key: a step-up refusal never spends the Idempotency-Key (rule 6).
  router.use(adminSessionsRevokeAllRoute.path, deps.guards.requireAdmin('admins.sessions.revoke'));
  router.use(adminSessionsRevokeAllRoute.path, idempotent(deps.idempotency));
  router.openapi(adminSessionsRevokeAllRoute, async (c) => {
    const body = c.req.valid('json');
    const result = await sessions.revokeAll(
      authorityOf(c, 'admins.sessions.revoke', body.reason),
      body.admin_id,
    );
    if (!result.ok) return refuse(result);
    return c.json({ revoked: result.revoked }, 200);
  });

  // DELETE only: `/admin-sessions/revoke-all` is a POST with its own guard above.
  router.on(
    'DELETE',
    '/admin-sessions/:session_id',
    deps.guards.requireAdmin('admins.sessions.revoke'),
    idempotent(deps.idempotency),
  );
  router.openapi(adminSessionRevokeRoute, async (c) => {
    const result = await sessions.revokeAny(
      authorityOf(c, 'admins.sessions.revoke', c.req.valid('json').reason),
      c.req.valid('param').session_id,
    );
    if (!result.ok) return refuse(result);
    return c.body(null, 204);
  });

  return router;
};
