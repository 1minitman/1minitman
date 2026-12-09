import type { Environment, ProblemCode } from '@1minitman/contracts';
import {
  adminSecurityAlertRespondRoute,
  adminSecurityAlertsListRoute,
} from '@1minitman/contracts/routes';
import type { Context, Next } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import type { AlertRow, SecurityAlerts } from '../application/security-alerts';
import { ALERT_MANAGER_PERMISSION } from '../infrastructure/alerts-repository';
import { clearedSessionCookie } from '../infrastructure/session-cookie';
import { callerFrom } from './sign-in-routes';

// Sign-in alerts (MOD-01-API-09 (a), rules 22 and 23, [ADM A03], TRX-121).

const refuse = (refusal: { code: ProblemCode; details?: unknown }): never => {
  throw new ProblemError(refusal.code, refusal.details as ProblemDetails | undefined);
};

const alertItem = (row: AlertRow) => ({
  id: row.id,
  rule: row.rule,
  admin_id: row.adminId,
  ip: row.ip,
  ip_prefix: row.ipPrefix,
  country: row.country,
  city: row.city,
  evidence: row.evidence,
  status: row.status,
  responded_by: row.respondedBy,
  responded_at: row.respondedAt?.toISOString() ?? null,
  incident_id: row.incidentId,
  created_at: row.createdAt.toISOString(),
});

export const mountAlertRoutes = (
  router: Router,
  deps: {
    appEnv: Environment;
    guards: AdminGuards;
    alerts: SecurityAlerts;
    idempotency: IdempotencyStore;
  },
): Router => {
  const { alerts } = deps;
  // The full pipeline for `admins.manage` (with its step-up), run only when the alert is
  // another admin's and the answer is "This wasn't me".
  const manager = deps.guards.requireAdmin(ALERT_MANAGER_PERMISSION);

  router.use(adminSecurityAlertsListRoute.path, deps.guards.requireAdminSession());
  router.openapi(adminSecurityAlertsListRoute, async (c) => {
    const { admin_id: adminId, status, rule, ...query } = c.req.valid('query');
    const page = await alerts.list(currentAdmin(c).adminId, query, {
      ...(adminId ? { adminId } : {}),
      ...(status ? { status } : {}),
      ...(rule ? { rule } : {}),
    });
    return c.json({ ...page, items: page.items.map(alertItem) }, 200);
  });

  const respondPath = '/security-alerts/:alert_id/respond';
  router.on('POST', respondPath, deps.guards.requireAdminSession());
  // Who may answer is decided before the key is claimed: a refusal never spends it (rule 6).
  router.on('POST', respondPath, async (c: Context<AppEnv, string>, next: Next) => {
    const access = await alerts.access(currentAdmin(c).adminId, c.req.param('alert_id') ?? '');
    if (!access.ok) return refuse(access);
    if (access.own) return next();
    const body = (await c.req.raw
      .clone()
      .json()
      .catch(() => null)) as { answer?: unknown; reason?: unknown } | null;
    if (body?.answer !== 'not_me') return next();
    // Rule 5: "This wasn't me" for someone else gives a reason.
    if (body.reason === undefined) {
      return refuse({
        code: 'validation',
        details: {
          errors: [{ path: 'reason', code: 'required', message: 'a reason is required' }],
        },
      });
    }
    return manager(c, next);
  });
  router.on('POST', respondPath, idempotent(deps.idempotency));
  router.openapi(adminSecurityAlertRespondRoute, async (c) => {
    const admin = currentAdmin(c);
    const alertId = c.req.valid('param').alert_id;
    const access = await alerts.access(admin.adminId, alertId);
    if (!access.ok) return refuse(access);
    const body = c.req.valid('json');
    const result = await alerts.respond(
      {
        caller: callerFrom(c),
        adminId: admin.adminId,
        sessionId: admin.sessionId,
        ...(access.own ? {} : { permissionKey: ALERT_MANAGER_PERMISSION }),
        ...(!access.own && body.reason ? { reason: body.reason } : {}),
      },
      alertId,
      body.answer,
    );
    if (!result.ok) return refuse(result);
    // "This wasn't me" on your own account ends this session too: the cookie goes with it.
    if (result.endedOwnSession) c.header('Set-Cookie', clearedSessionCookie(deps.appEnv));
    return c.json(alertItem(result.alert), 200);
  });

  return router;
};
