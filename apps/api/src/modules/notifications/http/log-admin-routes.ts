import {
  adminEmailSuppressionListRoute,
  adminEmailSuppressionRemoveRoute,
  adminEmailSuppressionSearchRoute,
  adminNotificationLogListRoute,
  adminTrustedContactMessageListRoute,
} from '@1minitman/contracts/routes';
import type { AdminGuards } from '../../../platform/auth/admin';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom } from '../../admin-access';
import type { DeliveryLogs } from '../infrastructure/delivery-logs';

// `/admin/v1` A26 logs (MOD-11-API-06; plan §4, [ADM A26], rule 20; TRX-165): the notification
// log, e-mail suppressions and trusted-contact messages under `notifications.read`; removing a
// suppression under `notifications.templates` with a reason (GAP-MOD11-24).

const READ = 'notifications.read';
const REMOVE = 'notifications.templates';

export interface LogAdminDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): every route refuses with 503. */
  logs?: DeliveryLogs;
}

const down = (): Promise<never> => Promise.reject(new ProblemError('dependency_unavailable'));
const unwired: DeliveryLogs = {
  notifications: down,
  suppressions: down,
  findSuppression: down,
  removeSuppression: down,
  trustedContactMessages: down,
};

export const mountLogAdminRoutes = (router: Router, deps: LogAdminDeps): Router => {
  const { guards } = deps;
  const logs = deps.logs ?? unwired;

  router.on(
    'GET',
    ['/notifications/logs', '/notifications/trusted-contact-messages', '/email-suppressions'],
    guards.requireAdmin(READ),
  );
  router.on('POST', '/email-suppressions/search', guards.requireAdmin(READ));
  router.on(
    'POST',
    '/email-suppressions/remove',
    guards.requireAdmin(REMOVE),
    idempotent(deps.idempotency),
  );

  router.openapi(adminNotificationLogListRoute, async (c) =>
    c.json((await logs.notifications(c.req.valid('query'))) as never, 200),
  );

  router.openapi(adminTrustedContactMessageListRoute, async (c) =>
    c.json((await logs.trustedContactMessages(c.req.valid('query'))) as never, 200),
  );

  router.openapi(adminEmailSuppressionListRoute, async (c) =>
    c.json((await logs.suppressions(c.req.valid('query'))) as never, 200),
  );

  router.openapi(adminEmailSuppressionSearchRoute, async (c) => {
    const found = await logs.findSuppression(c.req.valid('json').email);
    if (!found) throw new ProblemError('not_found');
    return c.json(found as never, 200);
  });

  router.openapi(adminEmailSuppressionRemoveRoute, async (c) => {
    const { email, reason } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: REMOVE, reason });
    const result = await logs.removeSuppression(context, email);
    if (!result.ok) throw new ProblemError(result.code, result.details as ProblemDetails);
    return c.json(result.value as never, 200);
  });

  return router;
};
