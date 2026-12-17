import {
  adminEscalationAcknowledgeRoute,
  adminEscalationAssignRoute,
  adminEscalationDetailRoute,
  adminEscalationRevealRoute,
  adminEscalationsListRoute,
  adminEscalationStepRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom, type Scope } from '../../admin-access';
import type { EscalationActor } from '../application/escalation-ports';
import type { Escalations } from '../application/escalations';
import { ESCALATION_PERMISSION } from '../domain/escalations';

// `/admin/v1` A15 (MOD-13-API-09, P-0587; plan §4.1, rules 23, 30; TRX-026). The guard runs
// `safety.escalations` as a scoped permission: each handler matches the escalation against the
// admin's scopes (404 outside them), and the queue filters by scope in its query. Every write
// carries a reason (the permission requires one) and an Idempotency-Key. The reveal (rule 24) and
// the reassigner (rule 30, `escalationReassigner`) are P-0588's.

export interface EscalationRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** The admin's scopes for a permission (`adminScopes`). */
  scopesOf: (adminId: string, permission: string) => Promise<Scope[]>;
  /** Absent (documents, tests of other modules): every route answers 503. */
  escalations?: Escalations;
}

export const mountEscalationRoutes = (router: Router, deps: EscalationRoutesDeps): Router => {
  const read = deps.guards.requireAdmin(ESCALATION_PERMISSION, { scoped: true });
  const write = [read, idempotent(deps.idempotency)] as const;
  router.on('GET', ['/escalations', '/escalations/:id'], read);
  router.on(
    'POST',
    ['/escalations/:id/acknowledge', '/escalations/:id/assign', '/escalations/:id/reveal'],
    ...write,
  );
  router.on('PATCH', '/escalations/:id', ...write);

  const service = (): Escalations => {
    if (!deps.escalations) throw new ProblemError('dependency_unavailable');
    return deps.escalations;
  };
  const actor = async (c: Context<AppEnv>, reason?: string): Promise<EscalationActor> => {
    const admin = currentAdmin(c);
    return {
      context: auditContextFrom(c, { permissionKey: ESCALATION_PERMISSION, reason }),
      adminId: admin.adminId,
      scopes: await deps.scopesOf(admin.adminId, ESCALATION_PERMISSION),
    };
  };

  router.openapi(adminEscalationsListRoute, async (c) => {
    const escalations = service();
    return c.json((await escalations.queue(await actor(c), c.req.valid('query'))) as never, 200);
  });

  router.openapi(adminEscalationDetailRoute, async (c) => {
    const escalations = service();
    return c.json(
      (await escalations.detail(await actor(c), c.req.valid('param').id)) as never,
      200,
    );
  });

  router.openapi(adminEscalationAcknowledgeRoute, async (c) => {
    const escalations = service();
    const input = c.req.valid('json');
    return c.json(
      (await escalations.acknowledge(
        await actor(c, input.reason),
        c.req.valid('param').id,
        input,
      )) as never,
      200,
    );
  });

  router.openapi(adminEscalationStepRoute, async (c) => {
    const escalations = service();
    const input = c.req.valid('json');
    return c.json(
      (await escalations.step(
        await actor(c, input.reason),
        c.req.valid('param').id,
        input,
      )) as never,
      200,
    );
  });

  router.openapi(adminEscalationAssignRoute, async (c) => {
    const escalations = service();
    const input = c.req.valid('json');
    return c.json(
      (await escalations.assign(
        await actor(c, input.reason),
        c.req.valid('param').id,
        input.admin_id,
      )) as never,
      200,
    );
  });

  // Rule 24 (P-0588): the reason is required by the contract; the value is answered, never logged.
  router.openapi(adminEscalationRevealRoute, async (c) => {
    const escalations = service();
    const input = c.req.valid('json');
    return c.json(
      (await escalations.reveal(
        await actor(c, input.reason),
        c.req.valid('param').id,
        input,
      )) as never,
      200,
    );
  });

  return router;
};
