import type { ProblemCode } from '@1minitman/contracts';
import {
  adminDeactivateRoute,
  adminInviteRoute,
  adminReactivateRoute,
  adminResendInviteRoute,
  adminResetMfaRoute,
  adminSuspendRoute,
  adminUnlockRoute,
  adminUpdateRoute,
  adminUserRoute,
  adminUsersListRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import type { AdminDirectory, AdminStatus } from '../infrastructure/admin-directory';
import type { ApprovalActor, ApprovalEngine } from '../infrastructure/approval-engine';
import { approvalAccepted } from './approval-routes';
import { callerFrom } from './sign-in-routes';

// Admin user management (MOD-01-API-08, rules 41–45, [ADM A08]; TRX-120). Reads need
// `admins.read`. Every write but a plain unlock needs `admins.manage` (reason, step-up) and
// becomes an approval request, made by its executor when a second admin approves (rule 7). An
// unlock needs `admins.unlock` and is done at once, unless a security incident linked to the lock
// is open: then it is a request too (rule 44).

const refuse = (refusal: { code: ProblemCode; details?: unknown }): never => {
  throw new ProblemError(refusal.code, refusal.details as ProblemDetails | undefined);
};

export const mountAdminManagementRoutes = (
  router: Router,
  deps: {
    guards: AdminGuards;
    directory: AdminDirectory;
    approvals: ApprovalEngine;
    idempotency: IdempotencyStore;
  },
): Router => {
  const { directory, approvals } = deps;
  const read = deps.guards.requireAdmin('admins.read');
  const manage = [deps.guards.requireAdmin('admins.manage'), idempotent(deps.idempotency)] as const;
  const unlock = [deps.guards.requireAdmin('admins.unlock'), idempotent(deps.idempotency)] as const;

  const actorOf = (c: Context<AppEnv>): ApprovalActor => {
    const admin = currentAdmin(c);
    return { caller: callerFrom(c), adminId: admin.adminId, sessionId: admin.sessionId };
  };

  /** Asks for the change; 202 with the request, or the refusal. */
  const ask = async (
    c: Context<AppEnv>,
    action: string,
    targetId: string | null,
    body: { reason: string; approver_id?: string | undefined },
    change: Record<string, unknown>,
  ) => {
    const result = await approvals.request(actorOf(c), {
      action,
      targetId,
      change,
      reason: body.reason,
      ...(body.approver_id ? { approverId: body.approver_id } : {}),
    });
    if (!result.ok) return refuse(result);
    return c.json(approvalAccepted(result), 202);
  };

  // Reads: guarded for GET only; the writes on the same paths have their own guards.
  router.on('GET', '/admins', read);
  router.on('GET', '/admins/:admin_id', read);

  router.openapi(adminUsersListRoute, async (c) => {
    const { status, role, country, mfa_gap, inactive_days, q, ...query } = c.req.valid('query');
    const page = await directory.list(currentAdmin(c).adminId, query, {
      ...(status ? { status: status as AdminStatus } : {}),
      ...(role ? { role } : {}),
      ...(country ? { country } : {}),
      ...(mfa_gap ? { mfaGap: mfa_gap === 'true' } : {}),
      ...(inactive_days ? { inactiveDays: Number(inactive_days) as 30 | 60 | 90 } : {}),
      ...(q ? { q } : {}),
    });
    return c.json(page, 200);
  });

  router.openapi(adminUserRoute, async (c) => {
    const admin = await directory.detail(currentAdmin(c).adminId, c.req.valid('param').admin_id);
    if (!admin) return refuse({ code: 'not_found' });
    return c.json(admin, 200);
  });

  // Writes: the guard first, then the key, so a step-up refusal never spends it (rule 6).
  router.on('POST', '/admins/invite', ...manage);
  router.on('PATCH', '/admins/:admin_id', ...manage);
  for (const verb of ['resend-invite', 'suspend', 'reactivate', 'deactivate', 'reset-mfa']) {
    router.on('POST', `/admins/:admin_id/${verb}`, ...manage);
  }
  router.on('POST', '/admins/:admin_id/unlock', ...unlock);

  router.openapi(adminInviteRoute, async (c) => {
    const { reason, approver_id, ...invite } = c.req.valid('json');
    // An address in use: a deactivated admin is re-invited (the same row, GAP-MOD01-10 (c));
    // any other status is a duplicate.
    const holder = await directory.byEmail(invite.email);
    if (holder && holder.status !== 'deactivated') {
      return refuse({ code: 'duplicate', details: { detail: 'an admin has this address' } });
    }
    if (holder && !(await directory.isSuperAdmin(currentAdmin(c).adminId))) {
      return refuse({ code: 'permission', details: { permission: 'super_admin' } });
    }
    return ask(
      c,
      'admin.invite',
      holder?.id ?? null,
      { reason, approver_id },
      {
        email: invite.email,
        full_name: invite.full_name,
        display_name: invite.display_name,
        roles: invite.roles.map((role) => ({
          role_id: role.role_id,
          scope_kind: role.scope_kind,
          scope_value: role.scope_value ?? null,
          expires_at: role.expires_at ?? null,
        })),
      },
    );
  });

  router.openapi(adminUpdateRoute, async (c) => {
    const { reason, approver_id, ...names } = c.req.valid('json');
    return ask(c, 'admin.update', c.req.valid('param').admin_id, { reason, approver_id }, names);
  });

  const simple = [
    [adminResendInviteRoute, 'admin.invite.resend'],
    [adminSuspendRoute, 'admin.suspend'],
    [adminReactivateRoute, 'admin.reactivate'],
    [adminResetMfaRoute, 'admin.mfa.reset'],
  ] as const;
  for (const [route, action] of simple) {
    router.openapi(route, async (c) => {
      const body = c.req.valid('json');
      return ask(c, action, c.req.valid('param').admin_id, body, {});
    });
  }

  router.openapi(adminDeactivateRoute, async (c) => {
    const { reason, approver_id, reassign_to } = c.req.valid('json');
    return ask(
      c,
      'admin.deactivate',
      c.req.valid('param').admin_id,
      { reason, approver_id },
      { reassign_to: reassign_to ?? null },
    );
  });

  router.openapi(adminUnlockRoute, async (c) => {
    const body = c.req.valid('json');
    const adminId = c.req.valid('param').admin_id;
    const result = await directory.unlock(actorOf(c), adminId, body.reason);
    if (result.ok) return c.json({ unlocked: true as const }, 200);
    if ('approvalRequired' in result) return ask(c, 'admin.unlock', adminId, body, {});
    return refuse(result);
  });

  return router;
};
