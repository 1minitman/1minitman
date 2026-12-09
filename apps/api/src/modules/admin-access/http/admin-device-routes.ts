import type { ProblemCode } from '@1minitman/contracts';
import {
  adminDeviceRegisterRoute,
  adminDeviceRevokeRoute,
  adminDevicesListRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import type { AdminDevices, DeviceStatus } from '../infrastructure/admin-devices';
import type { ApprovalActor } from '../infrastructure/approval-engine';
import { approvalAccepted } from './approval-routes';
import { callerFrom } from './sign-in-routes';

// Trusted devices (MOD-01-API-09 (b), [ADM A03]; TRX-122). Every signed-in admin may call these
// routes: the session part of the pipeline guards them, and the service decides the rest (own
// device or `admins.manage`; step-up on the writes).

const refuse = (refusal: { code: ProblemCode; details?: unknown }): never => {
  throw new ProblemError(refusal.code, refusal.details as ProblemDetails | undefined);
};

export const mountAdminDeviceRoutes = (
  router: Router,
  deps: { guards: AdminGuards; devices: AdminDevices; idempotency: IdempotencyStore },
): Router => {
  const { devices } = deps;
  const session = deps.guards.requireAdminSession();
  const write = [session, idempotent(deps.idempotency)] as const;

  const actorOf = (c: Context<AppEnv>): ApprovalActor => {
    const admin = currentAdmin(c);
    return { caller: callerFrom(c), adminId: admin.adminId, sessionId: admin.sessionId };
  };

  router.on('GET', '/admin-devices', session);
  router.on('POST', '/admin-devices', ...write);
  router.on('POST', '/admin-devices/:device_id/revoke', ...write);

  router.openapi(adminDevicesListRoute, async (c) => {
    const { admin_id, status, ...query } = c.req.valid('query');
    const page = await devices.list(currentAdmin(c).adminId, query, {
      ...(admin_id ? { adminId: admin_id } : {}),
      ...(status ? { status: status as DeviceStatus } : {}),
    });
    if ('ok' in page) return refuse(page);
    return c.json(page, 200);
  });

  router.openapi(adminDeviceRegisterRoute, async (c) => {
    const result = await devices.register(actorOf(c), c.req.valid('json'));
    if (!result.ok) return refuse(result);
    return c.json(approvalAccepted(result), 202);
  });

  router.openapi(adminDeviceRevokeRoute, async (c) => {
    const result = await devices.revoke(
      actorOf(c),
      c.req.valid('param').device_id,
      c.req.valid('json').reason,
    );
    if (!result.ok) return refuse(result);
    return c.json(result.device, 200);
  });

  return router;
};
