import {
  adminIncidentCreateRoute,
  adminIncidentGetRoute,
  adminIncidentListRoute,
  adminIncidentPatchRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { expectedVersion, requireIfMatch, setETag } from '../../../platform/concurrency/if-match';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom } from '../../admin-access';
import type { IncidentActor, Incidents } from '../application/ports';
import { INCIDENTS_PERMISSION } from '../domain/incidents';

// `/admin/v1/network/incidents` (MOD-17-API-05, P-0656; MOD-17 plan §4.1; TRX-437). Every route
// needs `security.incidents`; the guard takes the reason and the step-up from the permission's
// flags (a reason and a fresh step-up for writes, migration 0205).

export interface IncidentRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): every route answers 503. */
  incidents?: Incidents;
}

export const mountIncidentRoutes = (router: Router, deps: IncidentRoutesDeps): Router => {
  const guard = deps.guards.requireAdmin(INCIDENTS_PERMISSION);
  router.on('GET', ['/network/incidents', '/network/incidents/:id'], guard);
  router.on('POST', '/network/incidents', guard, idempotent(deps.idempotency));
  router.on(
    'PATCH',
    '/network/incidents/:id',
    guard,
    requireIfMatch(),
    idempotent(deps.idempotency),
  );

  const service = (): Incidents => {
    if (!deps.incidents) throw new ProblemError('dependency_unavailable');
    return deps.incidents;
  };
  const actor = (c: Context<AppEnv>, reason: string): IncidentActor => ({
    context: auditContextFrom(c, { permissionKey: INCIDENTS_PERMISSION, reason }),
    adminId: currentAdmin(c).adminId,
  });

  router.openapi(adminIncidentListRoute, async (c) =>
    c.json((await service().list(c.req.valid('query'))) as never, 200),
  );

  router.openapi(adminIncidentGetRoute, async (c) => {
    const found = await service().get(c.req.valid('param').id);
    setETag(c, found.version);
    return c.json(found.incident as never, 200);
  });

  router.openapi(adminIncidentCreateRoute, async (c) => {
    const input = c.req.valid('json');
    const created = await service().create(actor(c, input.reason), input);
    setETag(c, created.version);
    return c.json(created.incident as never, 201);
  });

  router.openapi(adminIncidentPatchRoute, async (c) => {
    const input = c.req.valid('json');
    const written = await service().patch(
      actor(c, input.reason),
      c.req.valid('param').id,
      input,
      expectedVersion(c),
    );
    setETag(c, written.version);
    return c.json(written.incident as never, 200);
  });

  return router;
};
