import type { ProblemCode } from '@1minitman/contracts';
import {
  adminEffectivePermissionsRoute,
  adminGrantCreateRoute,
  adminGrantExtendRoute,
  adminGrantRevokeRoute,
  adminGrantsListRoute,
  adminPermissionsListRoute,
  adminRoleCloneRoute,
  adminRoleCreateRoute,
  adminRoleHistoryRoute,
  adminRoleMatrixRoute,
  adminRolePermissionsRoute,
  adminRoleRestoreRoute,
  adminRoleRetireRoute,
  adminRoleRoute,
  adminRolesListRoute,
  adminRoleUpdateRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import type { ApprovalEngine } from '../infrastructure/approval-engine';
import type { RbacReader } from '../infrastructure/rbac-reader';
import { approvalAccepted } from './approval-routes';
import { callerFrom } from './sign-in-routes';

// Roles, permissions and grants (MOD-01-API-07, [ADM A05]; rules 25–31). Reads need
// `roles.read`; every write needs `roles.manage` (reason, step-up) and becomes an approval
// request: the change is made by its executor when a second admin approves (rule 7).

const refuse = (refusal: { code: ProblemCode; details?: unknown }): never => {
  throw new ProblemError(refusal.code, refusal.details as ProblemDetails | undefined);
};

export const mountRbacRoutes = (
  router: Router,
  deps: {
    guards: AdminGuards;
    rbac: RbacReader;
    approvals: ApprovalEngine;
    idempotency: IdempotencyStore;
  },
): Router => {
  const { rbac, approvals } = deps;
  const read = deps.guards.requireAdmin('roles.read');
  const write = [deps.guards.requireAdmin('roles.manage'), idempotent(deps.idempotency)] as const;

  /** Asks for the change; 202 with the request, or the refusal. */
  const ask = async (
    c: Context<AppEnv>,
    action: string,
    targetId: string | null,
    body: { reason: string; approver_id?: string | undefined },
    change: Record<string, unknown>,
  ) => {
    const admin = currentAdmin(c);
    const result = await approvals.request(
      { caller: callerFrom(c), adminId: admin.adminId, sessionId: admin.sessionId },
      {
        action,
        targetId,
        change,
        reason: body.reason,
        ...(body.approver_id ? { approverId: body.approver_id } : {}),
      },
    );
    if (!result.ok) return refuse(result);
    return c.json(approvalAccepted(result), 202);
  };

  // Reads. Each path is guarded for GET only: the writes on the same paths have their own.
  for (const path of [
    '/permissions',
    '/roles',
    '/roles/:role_id',
    '/roles/:role_id/history',
    '/matrix',
    '/grants',
  ]) {
    router.on('GET', path, read);
  }
  router.on('GET', '/admins/:admin_id/effective-permissions', read);

  router.openapi(adminPermissionsListRoute, async (c) =>
    c.json({ items: await rbac.permissions() }, 200),
  );
  router.openapi(adminRolesListRoute, async (c) => c.json({ items: await rbac.roles() }, 200));
  router.openapi(adminRoleRoute, async (c) => {
    const role = await rbac.role(c.req.valid('param').role_id);
    if (!role) return refuse({ code: 'not_found' });
    return c.json(role, 200);
  });
  router.openapi(adminRoleHistoryRoute, async (c) => {
    const page = await rbac.roleHistory(c.req.valid('param').role_id, c.req.valid('query'));
    if (!page) return refuse({ code: 'not_found' });
    return c.json(page, 200);
  });
  router.openapi(adminRoleMatrixRoute, async (c) => c.json(await rbac.matrix(), 200));
  router.openapi(adminGrantsListRoute, async (c) => {
    const { admin_id: adminId, role_id: roleId, status, ...query } = c.req.valid('query');
    const page = await rbac.grants(query, {
      ...(adminId ? { adminId } : {}),
      ...(roleId ? { roleId } : {}),
      ...(status ? { status } : {}),
    });
    return c.json(page, 200);
  });
  router.openapi(adminEffectivePermissionsRoute, async (c) => {
    const rows = await rbac.effectivePermissions(c.req.valid('param').admin_id);
    if (!rows) return refuse({ code: 'not_found' });
    return c.json({ items: rows }, 200);
  });

  // Writes: the guard first, then the key, so a step-up refusal never spends it (rule 6).
  router.on('POST', '/roles', ...write);
  router.on('PATCH', '/roles/:role_id', ...write);
  router.on('PUT', '/roles/:role_id/permissions', ...write);
  for (const verb of ['clone', 'retire', 'restore']) {
    router.on('POST', `/roles/:role_id/${verb}`, ...write);
  }
  router.on('POST', '/grants', ...write);
  for (const verb of ['revoke', 'extend']) router.on('POST', `/grants/:grant_id/${verb}`, ...write);

  router.openapi(adminRoleCreateRoute, async (c) => {
    const { reason, approver_id, ...role } = c.req.valid('json');
    return ask(
      c,
      'role.create',
      null,
      { reason, approver_id },
      {
        ...role,
        max_holders: role.max_holders ?? null,
      },
    );
  });

  router.openapi(adminRoleUpdateRoute, async (c) => {
    const { reason, approver_id, ...edit } = c.req.valid('json');
    return ask(c, 'role.update', c.req.valid('param').role_id, { reason, approver_id }, edit);
  });

  router.openapi(adminRolePermissionsRoute, async (c) => {
    const { reason, approver_id, permissions } = c.req.valid('json');
    return ask(
      c,
      'role.permissions.set',
      c.req.valid('param').role_id,
      { reason, approver_id },
      {
        permissions,
      },
    );
  });

  router.openapi(adminRoleCloneRoute, async (c) => {
    const { reason, approver_id, ...role } = c.req.valid('json');
    const sourceId = c.req.valid('param').role_id;
    // The permissions are copied as they are now; the request carries them.
    const source = await rbac.role(sourceId);
    if (!source) return refuse({ code: 'not_found' });
    return ask(
      c,
      'role.clone',
      null,
      { reason, approver_id },
      {
        ...role,
        max_holders: role.max_holders ?? null,
        permissions: source.permissions.map((permission) => permission.key),
        source_role_id: sourceId,
      },
    );
  });

  for (const [route, action] of [
    [adminRoleRetireRoute, 'role.retire'],
    [adminRoleRestoreRoute, 'role.restore'],
  ] as const) {
    router.openapi(route, async (c) =>
      ask(c, action, c.req.valid('param').role_id, c.req.valid('json'), {}),
    );
  }

  router.openapi(adminGrantCreateRoute, async (c) => {
    const { reason, approver_id, admin_id: adminId, ...grant } = c.req.valid('json');
    return ask(
      c,
      'grant.create',
      adminId,
      { reason, approver_id },
      {
        role_id: grant.role_id,
        scope_kind: grant.scope_kind,
        scope_value: grant.scope_value ?? null,
        expires_at: grant.expires_at ?? null,
      },
    );
  });

  router.openapi(adminGrantRevokeRoute, async (c) =>
    ask(c, 'grant.revoke', c.req.valid('param').grant_id, c.req.valid('json'), {}),
  );

  router.openapi(adminGrantExtendRoute, async (c) => {
    const { reason, approver_id, expires_at: expiresAt } = c.req.valid('json');
    return ask(
      c,
      'grant.extend',
      c.req.valid('param').grant_id,
      { reason, approver_id },
      {
        expires_at: expiresAt,
      },
    );
  });

  return router;
};
