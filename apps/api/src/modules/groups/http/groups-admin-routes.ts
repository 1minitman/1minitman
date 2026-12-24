import {
  adminGroupApproveRoute,
  adminGroupDetailRoute,
  adminGroupMembersRoute,
  adminGroupDismissReportsRoute,
  adminGroupMemberRemoveRoute,
  adminGroupPauseRoute,
  adminGroupRemoveRoute,
  adminGroupRequestRenameRoute,
  adminGroupResumeRoute,
  adminGroupsListRoute,
  adminGroupTransferRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom, type Scope } from '../../admin-access';
import type { GroupsAdmin, GroupsAdminActor } from '../application/groups-admin';

// `/admin/v1` A18 Groups (MOD-12-API-09, P-0584). The guard runs `groups.moderate` as a scoped
// permission: each handler matches the group against the admin's scopes itself (404 outside them,
// rule 21) and the list filters by scope in the query. Every write takes an Idempotency-Key and a
// reason, which lands in its audit row.

const PERMISSION = 'groups.moderate';
const ID = '{[0-9a-fA-F-]{36}}';

export interface GroupsAdminRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** The admin's scopes for a permission (`adminScopes`); comes with the service. */
  scopesOf?: (adminId: string, permission: string) => Promise<Scope[]>;
  /** Absent (documents, tests of other modules): every route answers 503. */
  groups?: GroupsAdmin;
}

export const mountGroupsAdminRoutes = (router: Router, deps: GroupsAdminRoutesDeps): Router => {
  const read = deps.guards.requireAdmin(PERMISSION, { scoped: true });
  const write = [read, idempotent(deps.idempotency)] as const;
  router.on('GET', ['/groups', `/groups/:id${ID}`, `/groups/:id${ID}/members`], read);
  router.on(
    'POST',
    [
      `/groups/:id${ID}/approve`,
      `/groups/:id${ID}/pause`,
      `/groups/:id${ID}/resume`,
      `/groups/:id${ID}/remove`,
      `/groups/:id${ID}/dismiss-reports`,
      `/groups/:id${ID}/transfer`,
      `/groups/:id${ID}/request-rename`,
      `/groups/:id${ID}/members/:userId${ID}/remove`,
    ],
    ...write,
  );

  const service = (): GroupsAdmin => {
    if (!deps.groups || !deps.scopesOf) throw new ProblemError('dependency_unavailable');
    return deps.groups;
  };
  const actor = async (c: Context<AppEnv>, reason?: string): Promise<GroupsAdminActor> => {
    const admin = currentAdmin(c);
    return {
      context: auditContextFrom(c, { permissionKey: PERMISSION, reason }),
      adminId: admin.adminId,
      scopes: deps.scopesOf ? await deps.scopesOf(admin.adminId, PERMISSION) : [],
    };
  };

  router.openapi(adminGroupsListRoute, async (c) => {
    const groups = service();
    return c.json((await groups.list(await actor(c), c.req.valid('query'))) as never, 200);
  });
  router.openapi(adminGroupDetailRoute, async (c) => {
    const groups = service();
    return c.json((await groups.detail(await actor(c), c.req.valid('param').id)) as never, 200);
  });
  router.openapi(adminGroupMembersRoute, async (c) => {
    const groups = service();
    return c.json(
      (await groups.members(
        await actor(c),
        c.req.valid('param').id,
        c.req.valid('query'),
      )) as never,
      200,
    );
  });
  for (const [route, action] of [
    [adminGroupApproveRoute, 'approve'],
    [adminGroupPauseRoute, 'pause'],
    [adminGroupResumeRoute, 'resume'],
    [adminGroupRemoveRoute, 'remove'],
  ] as const) {
    router.openapi(route, async (c) => {
      const groups = service();
      const { reason } = c.req.valid('json');
      return c.json(
        (await groups.act(await actor(c, reason), c.req.valid('param').id, action)) as never,
        200,
      );
    });
  }
  router.openapi(adminGroupDismissReportsRoute, async (c) => {
    const groups = service();
    const { reason } = c.req.valid('json');
    return c.json(
      (await groups.dismissReports(await actor(c, reason), c.req.valid('param').id)) as never,
      200,
    );
  });
  router.openapi(adminGroupTransferRoute, async (c) => {
    const groups = service();
    const { reason, user_id } = c.req.valid('json');
    return c.json(
      (await groups.transfer(await actor(c, reason), c.req.valid('param').id, user_id)) as never,
      200,
    );
  });
  router.openapi(adminGroupRequestRenameRoute, async (c) => {
    const groups = service();
    const { reason, note_key } = c.req.valid('json');
    return c.json(
      (await groups.requestRename(
        await actor(c, reason),
        c.req.valid('param').id,
        note_key,
      )) as never,
      200,
    );
  });
  router.openapi(adminGroupMemberRemoveRoute, async (c) => {
    const groups = service();
    const { reason } = c.req.valid('json');
    const { id, userId } = c.req.valid('param');
    return c.json((await groups.removeMember(await actor(c, reason), id, userId)) as never, 200);
  });
  return router;
};
