import {
  adminAppealClaimRoute,
  adminAppealDecideRoute,
  adminAppealEvidenceRoute,
  adminAppealGetRoute,
  adminAppealListRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom, type Scope } from '../../admin-access';
import type { SafetyAppeals } from '../application/appeals';
import type { AppealActor } from '../application/ports';
import { APPEALS_PERMISSION } from '../domain/appeals';

// `/admin/v1/appeals` A16 (MOD-09-API-08, P-0494; plan §4.1, rules 21–25; [ADM A16]; TRX-284).
// Each guard runs its permission scoped; the store matches the appeal against the admin's scopes
// (404 outside them). Evidence is gated like reported evidence: a reason and a fresh step-up.

const EVIDENCE_PERMISSION = 'conversations.read_reported';

export interface AppealRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  scopesOf: (adminId: string, permission: string) => Promise<Scope[]>;
  /** Absent: every route answers 503. */
  appeals?: SafetyAppeals;
}

export const mountAppealRoutes = (router: Router, deps: AppealRoutesDeps): Router => {
  const decide = deps.guards.requireAdmin(APPEALS_PERMISSION, { scoped: true });
  router.on('GET', ['/appeals', '/appeals/:id'], decide);
  router.on(
    'POST',
    ['/appeals/:id/claim', '/appeals/:id/decide'],
    decide,
    idempotent(deps.idempotency),
  );
  router.on(
    'POST',
    '/appeals/:id/evidence',
    deps.guards.requireAdmin(EVIDENCE_PERMISSION, { scoped: true }),
  );

  const service = (): SafetyAppeals => {
    if (!deps.appeals) throw new ProblemError('dependency_unavailable');
    return deps.appeals;
  };
  const actor = async (
    c: Context<AppEnv>,
    permission: string,
    reason?: string,
  ): Promise<AppealActor> => {
    const admin = currentAdmin(c);
    return {
      context: auditContextFrom(c, { permissionKey: permission, reason }),
      adminId: admin.adminId,
      scopes: await deps.scopesOf(admin.adminId, permission),
    };
  };

  router.openapi(adminAppealListRoute, async (c) => {
    const appeals = service();
    return c.json(
      (await appeals.list(await actor(c, APPEALS_PERMISSION), c.req.valid('query'))) as never,
      200,
    );
  });

  router.openapi(adminAppealGetRoute, async (c) => {
    const appeals = service();
    return c.json(
      (await appeals.detail(await actor(c, APPEALS_PERMISSION), c.req.valid('param').id)) as never,
      200,
    );
  });

  router.openapi(adminAppealClaimRoute, async (c) => {
    const appeals = service();
    const { reason } = c.req.valid('json');
    return c.json(
      (await appeals.claim(
        await actor(c, APPEALS_PERMISSION, reason),
        c.req.valid('param').id,
      )) as never,
      200,
    );
  });

  router.openapi(adminAppealDecideRoute, async (c) => {
    const appeals = service();
    const input = c.req.valid('json');
    const answer = await appeals.decide(
      await actor(c, APPEALS_PERMISSION, input.reason),
      c.req.valid('param').id,
      input,
    );
    if (answer.kind === 'pending_approval') {
      return c.json(
        {
          approval_id: answer.approvalId,
          status: 'pending' as const,
          expires_at: answer.expiresAt,
        } as never,
        202,
      );
    }
    return c.json(answer.appeal as never, 200);
  });

  router.openapi(adminAppealEvidenceRoute, async (c) => {
    const appeals = service();
    const { reason } = c.req.valid('json');
    const evidence = await appeals.evidence(
      await actor(c, EVIDENCE_PERMISSION, reason),
      c.req.valid('param').id,
    );
    // Rule 17's recommendation: evidence never sits in a cache.
    c.header('Cache-Control', 'no-store');
    return c.json(evidence as never, 200);
  });

  return router;
};
