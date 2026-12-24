import {
  adminRestrictionCreateRoute,
  adminRestrictionLiftRoute,
  adminSanctionOptionsRoute,
  adminSuspensionCreateRoute,
  adminSuspensionLiftRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, requireAnyAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom } from '../../admin-access';
import type { SanctionActor } from '../application/sanction-ports';
import type { Sanctions } from '../application/sanctions';
import type { SanctionOptions } from '../infrastructure/sanction-options';

// `/admin/v1` A11 sanctions (MOD-05-API-05, P-0401; plan §4.1, rules 9–12; TRX-026, TRX-214).
// Scoped permissions: the service matches the member against the admin's scopes (404 outside
// them, rule 2). `users.suspend` carries step-up, which the guard checks.

const RESTRICT = 'users.restrict';
const SUSPEND = 'users.suspend';

export interface SanctionRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): every route answers 503. */
  sanctions?: Sanctions;
  /** P-0695: the A11 dialogs' options; absent, that route answers 503. */
  options?: SanctionOptions;
}

export const mountSanctionRoutes = (router: Router, deps: SanctionRoutesDeps): Router => {
  const write = (permission: string) =>
    [deps.guards.requireAdmin(permission, { scoped: true }), idempotent(deps.idempotency)] as const;
  router.on(
    'POST',
    ['/members/:id/restrictions', '/members/:id/restrictions/:rid/lift'],
    ...write(RESTRICT),
  );
  router.on(
    'POST',
    ['/members/:id/suspensions', '/members/:id/suspensions/:rid/lift'],
    ...write(SUSPEND),
  );

  // P-0695 (GAP-MOD05-19): any of the three sanction permissions; `users.restrict` last, the
  // route's documented permission (requireAnyAdmin answers the last refusal).
  router.on(
    'GET',
    '/members/:id/sanction-options',
    requireAnyAdmin(deps.guards, ['users.suspend', 'users.ban', RESTRICT], { scoped: true }),
  );
  router.openapi(adminSanctionOptionsRoute, async (c) => {
    if (!deps.options) throw new ProblemError('dependency_unavailable');
    const { id } = c.req.valid('param');
    return c.json((await deps.options.read(currentAdmin(c).adminId, id)) as never, 200);
  });

  const service = (): Sanctions => {
    if (!deps.sanctions) throw new ProblemError('dependency_unavailable');
    return deps.sanctions;
  };
  const actor = (c: Context<AppEnv>, permission: string, reason: string): SanctionActor => ({
    context: auditContextFrom(c, { permissionKey: permission, reason }),
    adminId: currentAdmin(c).adminId,
    permission,
  });

  router.openapi(adminRestrictionCreateRoute, async (c) => {
    const sanctions = service();
    const input = c.req.valid('json');
    const { id } = c.req.valid('param');
    return c.json(
      (await sanctions.restrict(actor(c, RESTRICT, input.reason), id, input)) as never,
      200,
    );
  });

  router.openapi(adminRestrictionLiftRoute, async (c) => {
    const sanctions = service();
    const input = c.req.valid('json');
    const { id, rid } = c.req.valid('param');
    return c.json(
      (await sanctions.liftRestriction(actor(c, RESTRICT, input.reason), id, rid, input)) as never,
      200,
    );
  });

  router.openapi(adminSuspensionCreateRoute, async (c) => {
    const sanctions = service();
    const input = c.req.valid('json');
    const { id } = c.req.valid('param');
    return c.json(
      (await sanctions.suspend(actor(c, SUSPEND, input.reason), id, input)) as never,
      200,
    );
  });

  router.openapi(adminSuspensionLiftRoute, async (c) => {
    const sanctions = service();
    const input = c.req.valid('json');
    const { id, rid } = c.req.valid('param');
    return c.json(
      (await sanctions.liftSuspension(actor(c, SUSPEND, input.reason), id, rid, input)) as never,
      200,
    );
  });

  return router;
};
