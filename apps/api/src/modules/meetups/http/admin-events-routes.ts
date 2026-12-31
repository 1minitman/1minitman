import {
  adminMeetupEventCancelRoute,
  adminMeetupEventsListRoute,
  adminVenueCreateRoute,
  adminVenueDetailRoute,
  adminVenuePatchRoute,
  adminVenuesListRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import { expectedVersion, requireIfMatch, setETag } from '../../../platform/concurrency';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom, type Scope } from '../../admin-access';
import {
  EVENTS_PERMISSION,
  VENUES_PERMISSION,
  type AdminActor,
  type AdminEvents,
} from '../application/admin-events';

// `/admin/v1` A18 group events and venues (MOD-13-API-10a, P-0849; rules 25–27). Each guard runs
// its permission as a scoped one: the store matches the event or venue against the admin's scopes
// itself (404 outside them) and each list filters by scope in its query. Every write carries a
// reason and an Idempotency-Key; a venue edit also its `If-Match` (the `ETag` of a read). `POST /venues/import` (Google Places) is not mounted until the
// owner's key (GAP-MOD13-30).

export interface AdminEventsRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** The admin's scopes for a permission (`adminScopes`). */
  scopesOf: (adminId: string, permission: string) => Promise<Scope[]>;
  /** Absent (documents, tests of other modules): every route answers 503. */
  events?: AdminEvents;
  /**
   * P-1365 (GAP-MOD13-11): `meetup.updated` (`cancelled`) after a cancel has committed. A second
   * cancel is 409 and an idempotent replay never reaches the handler, so each cancel sends once.
   * Absent, no frame goes; a failure never fails the request.
   */
  cancelled?: (meetupId: string) => Promise<void>;
}

export const mountAdminEventsRoutes = (router: Router, deps: AdminEventsRoutesDeps): Router => {
  const events = deps.guards.requireAdmin(EVENTS_PERMISSION, { scoped: true });
  const venues = deps.guards.requireAdmin(VENUES_PERMISSION, { scoped: true });
  const once = idempotent(deps.idempotency);
  router.on('GET', '/events', events);
  router.on('POST', '/events/:id/cancel', events, once);
  router.on('GET', ['/venues', '/venues/:id'], venues);
  router.on('POST', '/venues', venues, once);
  router.on('PATCH', '/venues/:id', venues, requireIfMatch(), once);

  const service = (): AdminEvents => {
    if (!deps.events) throw new ProblemError('dependency_unavailable');
    return deps.events;
  };
  const actor = async (
    c: Context<AppEnv>,
    permission: string,
    reason?: string,
  ): Promise<AdminActor> => {
    const admin = currentAdmin(c);
    return {
      context: auditContextFrom(c, { permissionKey: permission, reason }),
      adminId: admin.adminId,
      scopes: await deps.scopesOf(admin.adminId, permission),
    };
  };

  router.openapi(adminMeetupEventsListRoute, async (c) => {
    const store = service();
    const query = c.req.valid('query');
    return c.json((await store.events(await actor(c, EVENTS_PERMISSION), query)) as never, 200);
  });

  router.openapi(adminMeetupEventCancelRoute, async (c) => {
    const store = service();
    const { reason, ...input } = c.req.valid('json');
    const id = c.req.valid('param').id;
    const body = await store.cancelEvent(await actor(c, EVENTS_PERMISSION, reason), id, input);
    try {
      await deps.cancelled?.(id);
    } catch {
      // Best effort (P-1365): a frame never fails the request.
    }
    return c.json(body as never, 200);
  });

  router.openapi(adminVenuesListRoute, async (c) => {
    const store = service();
    return c.json(
      (await store.venues(await actor(c, VENUES_PERMISSION), c.req.valid('query'))) as never,
      200,
    );
  });

  router.openapi(adminVenueDetailRoute, async (c) => {
    const store = service();
    const venue = await store.venue(await actor(c, VENUES_PERMISSION), c.req.valid('param').id);
    setETag(c, venue.updated_at);
    return c.json(venue as never, 200);
  });

  router.openapi(adminVenueCreateRoute, async (c) => {
    const store = service();
    const { reason, ...input } = c.req.valid('json');
    const venue = await store.createVenue(await actor(c, VENUES_PERMISSION, reason), input);
    setETag(c, venue.updated_at);
    return c.json(venue as never, 201);
  });

  // An edit names the version it read: 428 without `If-Match`, 412 on a stale tag.
  router.openapi(adminVenuePatchRoute, async (c) => {
    const store = service();
    const { reason, ...input } = c.req.valid('json');
    const venue = await store.updateVenue(
      await actor(c, VENUES_PERMISSION, reason),
      c.req.valid('param').id,
      input,
      expectedVersion(c),
    );
    setETag(c, venue.updated_at);
    return c.json(venue as never, 200);
  });

  return router;
};
