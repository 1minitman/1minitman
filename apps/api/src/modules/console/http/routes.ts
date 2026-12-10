import {
  adminNotificationListRoute,
  adminNotificationReadAllRoute,
  adminNotificationReadRoute,
  adminSavedViewCreateRoute,
  adminSavedViewDeleteRoute,
  adminSavedViewListRoute,
  adminSavedViewPatchRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { auditContextFrom, type AuditContext } from '../../admin-access';
import type { AppEnv } from '../../../platform/http/context';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { expectedVersion, requireIfMatch, setETag } from '../../../platform/concurrency';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import type { ConsoleRepository, Refusal } from '../infrastructure/console-repository';

// The console shell's notifications and saved views (MOD-00 stage B; GAP-MOD00-07, TRX-026). Any
// signed-in admin may call them; every row is their own, so no permission is checked and another
// admin's id is 404, as an unknown one is.

const refuse = (refusal: Refusal): never => {
  throw new ProblemError(refusal.code, refusal.details as ProblemDetails | undefined);
};

/**
 * The audit context of an own-row write: who, which session, address, agent and request, with no
 * permission key, since no permission opens these rows (the admin's own; GAP-MOD00-07).
 */
const ownContext = (c: Context<AppEnv>): AuditContext => {
  const { permissionKey: _none, ...context } = auditContextFrom(c, {
    permissionKey: '',
  }) as Extract<AuditContext, { actorKind: 'admin' }>;
  return context;
};

const down = (): Promise<never> => Promise.reject(new ProblemError('dependency_unavailable'));
/** Until the API is given a database for them, the routes answer 503. */
export const unwiredConsoleRepository: ConsoleRepository = {
  listNotifications: down,
  markRead: down,
  markAllRead: down,
  listViews: down,
  createView: down,
  patchView: down,
  deleteView: down,
};

export const mountConsoleRoutes = (
  router: Router,
  deps: { guards: AdminGuards; idempotency: IdempotencyStore; repository?: ConsoleRepository },
): Router => {
  const repository = deps.repository ?? unwiredConsoleRepository;
  const session = deps.guards.requireAdminSession();
  const write = [session, idempotent(deps.idempotency)] as const;

  router.on('GET', '/notifications', session);
  router.on('POST', '/notifications/read-all', ...write);
  router.on('POST', '/notifications/:notification_id/read', ...write);
  router.on('GET', '/saved-views', session);
  router.on('POST', '/saved-views', ...write);
  router.on(['PATCH', 'DELETE'], '/saved-views/:view_id', ...write, requireIfMatch());

  router.openapi(adminNotificationListRoute, async (c) => {
    const { unread, type, ...page } = c.req.valid('query');
    const result = await repository.listNotifications(currentAdmin(c).adminId, {
      ...page,
      unread: unread === 'true',
      type,
    });
    if (!result.ok) return refuse(result);
    return c.json(result.value, 200);
  });

  router.openapi(adminNotificationReadAllRoute, async (c) => {
    const marked = await repository.markAllRead(ownContext(c));
    return c.json({ marked }, 200);
  });

  router.openapi(adminNotificationReadRoute, async (c) => {
    const notification = await repository.markRead(
      ownContext(c),
      c.req.valid('param').notification_id,
    );
    if (!notification) throw new ProblemError('not_found');
    return c.json(notification, 200);
  });

  router.openapi(adminSavedViewListRoute, async (c) => {
    const views = await repository.listViews(currentAdmin(c).adminId, c.req.valid('query').module);
    return c.json({ items: views.map((entry) => entry.view) }, 200);
  });

  router.openapi(adminSavedViewCreateRoute, async (c) => {
    const result = await repository.createView(ownContext(c), c.req.valid('json'));
    if (!result.ok) return refuse(result);
    setETag(c, result.value.version);
    return c.json(result.value.view, 201);
  });

  router.openapi(adminSavedViewPatchRoute, async (c) => {
    const result = await repository.patchView(
      ownContext(c),
      c.req.valid('param').view_id,
      expectedVersion(c),
      c.req.valid('json'),
    );
    if (!result.ok) return refuse(result);
    setETag(c, result.value.version);
    return c.json(result.value.view, 200);
  });

  router.openapi(adminSavedViewDeleteRoute, async (c) => {
    const result = await repository.deleteView(
      ownContext(c),
      c.req.valid('param').view_id,
      expectedVersion(c),
    );
    if (!result.ok) return refuse(result);
    return c.body(null, 204);
  });

  return router;
};
