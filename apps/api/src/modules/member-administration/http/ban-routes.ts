import {
  memberBanRoute,
  memberDuplicateResolveRoute,
  memberUnbanRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import {
  approvalAccepted,
  callerFrom,
  type ApprovalActor,
  type ApprovalEngine,
} from '../../admin-access';
import type { MemberScope } from '../application/member-actions-ports';

export interface BanRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): every route answers 503. */
  approvals?: Pick<ApprovalEngine, 'request'>;
  scope?: MemberScope;
}

/**
 * `/admin/v1/members/*` ban, unban and duplicate resolution (MOD-05-API-06). Each asks for a
 * second admin's approval (`users.ban`, `users.merge`: reason, approval, re-auth in the
 * registry, so the guard steps up); a member outside the admin's scope is 404 (rule 2). The
 * executors in `infrastructure/ban-executors.ts` make the change when it is approved.
 */
export const mountBanRoutes = (router: Router, deps: BanRoutesDeps): Router => {
  const guarded = (path: string, permission: string) =>
    router.on(
      'POST',
      path,
      deps.guards.requireAdmin(permission, { scoped: true }),
      idempotent(deps.idempotency),
    );
  guarded('/members/:id/bans', 'users.ban');
  guarded('/members/:id/bans/:rid/lift', 'users.ban');
  // GAP-MOD05-21 (P-0725, TRX-504): a ban-evasion close is a ban, so it also passes the ban
  // route's own guard (users.ban, scoped, with its re-auth), after users.merge and before the
  // Idempotency-Key is taken, as the ban route orders them. An innocent close needs users.merge only.
  router.on(
    'POST',
    '/members/duplicates/resolve',
    deps.guards.requireAdmin('users.merge', { scoped: true }),
    createMiddleware<AppEnv>(async (c, next) => {
      const body = (await c.req.json().catch(() => null)) as { outcome?: unknown } | null;
      if (body?.outcome !== 'ban_evasion') return next();
      return deps.guards.requireAdmin('users.ban', { scoped: true })(c, next);
    }),
    idempotent(deps.idempotency),
  );

  const wired = () => {
    if (!deps.approvals || !deps.scope) throw new ProblemError('dependency_unavailable');
    return { approvals: deps.approvals, scope: deps.scope };
  };
  const inScope = async (
    c: Context<AppEnv>,
    scope: MemberScope,
    permission: string,
    ids: string[],
  ) => {
    const { adminId } = currentAdmin(c);
    for (const id of ids) {
      if (!(await scope.inScope(adminId, permission, id))) throw new ProblemError('not_found');
    }
  };
  const ask = async (
    c: Context<AppEnv>,
    approvals: Pick<ApprovalEngine, 'request'>,
    input: {
      action: string;
      targetId: string;
      change: Record<string, unknown>;
      reason: string;
      approverId?: string;
    },
  ) => {
    const admin = currentAdmin(c);
    const actor: ApprovalActor = {
      caller: callerFrom(c),
      adminId: admin.adminId,
      sessionId: admin.sessionId,
    };
    const result = await approvals.request(actor, {
      action: input.action,
      targetId: input.targetId,
      change: input.change,
      reason: input.reason,
      ...(input.approverId ? { approverId: input.approverId } : {}),
    });
    if (!result.ok) {
      throw new ProblemError(result.code, result.details as ProblemDetails | undefined);
    }
    return c.json(approvalAccepted(result), 202);
  };

  router.openapi(memberBanRoute, async (c) => {
    const { approvals, scope } = wired();
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    await inScope(c, scope, 'users.ban', [id]);
    return ask(c, approvals, {
      action: 'member.ban',
      targetId: id,
      change: { reason_code: body.reason_code },
      reason: body.reason,
      approverId: body.approver_id,
    });
  });

  router.openapi(memberUnbanRoute, async (c) => {
    const { approvals, scope } = wired();
    const { id, rid } = c.req.valid('param');
    const body = c.req.valid('json');
    await inScope(c, scope, 'users.ban', [id]);
    return ask(c, approvals, {
      action: 'member.unban',
      targetId: rid,
      change: { member_id: id },
      reason: body.reason,
      approverId: body.approver_id,
    });
  });

  router.openapi(memberDuplicateResolveRoute, async (c) => {
    const { approvals, scope } = wired();
    const body = c.req.valid('json');
    await inScope(c, scope, 'users.merge', [body.close_id, body.keep_id]);
    // As the ban route: users.ban held, but not for the account banned, is 404 (rule 2).
    if (body.outcome === 'ban_evasion') await inScope(c, scope, 'users.ban', [body.close_id]);
    return ask(c, approvals, {
      action: 'member.duplicate.resolve',
      targetId: body.close_id,
      change: {
        keep_id: body.keep_id,
        outcome: body.outcome,
        ...(body.reason_code ? { reason_code: body.reason_code } : {}),
      },
      reason: body.reason,
      approverId: body.approver_id,
    });
  });

  return router;
};
