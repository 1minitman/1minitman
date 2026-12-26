import {
  adminEscalationAcknowledgeRoute,
  adminEscalationAssignRoute,
  adminEscalationDetailRoute,
  adminEscalationRevealRoute,
  adminEscalationsListRoute,
  adminEscalationStepRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom, type Scope } from '../../admin-access';
import { PII_READ_PERMISSION } from '../../member-administration';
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
  router.on('POST', ['/escalations/:id/acknowledge', '/escalations/:id/assign'], ...write);
  // P-1042 (TRX-818; P-1040 R8: STD-11 THR-55 over MOD-13 rule 24): a number (the member's or a
  // contact's) is PII, revealed only with `users.pii.read`, a reason and a step-up. The pipeline
  // runs for `users.pii.read` (its `requires_reauth` flag is the step-up), scoped: the handler
  // matches the member against that permission's scopes too. It runs before the
  // Idempotency-Key, so a step-up refusal never spends the key. Anything but the coarse area,
  // a body that cannot be read included, takes the guard (fail closed); the coarse area keeps
  // the desk's rule (`safety.escalations` and a reason).
  const piiGuard = deps.guards.requireAdmin(PII_READ_PERMISSION, { scoped: true });
  const numberReveal = createMiddleware<AppEnv>(async (c, next) => {
    const body = (await c.req.json().catch(() => null)) as { kind?: unknown } | null;
    if (body?.kind === 'coarse_area') return next();
    return piiGuard(c, next);
  });
  router.on('POST', '/escalations/:id/reveal', read, numberReveal, idempotent(deps.idempotency));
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
  // A number also carries the admin's `users.pii.read` scopes (P-1042 (TRX-818)).
  router.openapi(adminEscalationRevealRoute, async (c) => {
    const escalations = service();
    const input = c.req.valid('json');
    const who = await actor(c, input.reason);
    const revealer =
      input.kind === 'coarse_area'
        ? who
        : { ...who, piiScopes: await deps.scopesOf(who.adminId, PII_READ_PERMISSION) };
    return c.json(
      (await escalations.reveal(revealer, c.req.valid('param').id, input)) as never,
      200,
    );
  });

  return router;
};
