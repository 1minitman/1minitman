import {
  memberBulkSessionsRevokeRoute,
  memberContentClearRoute,
  memberCreditCreateRoute,
  memberGrantCreateRoute,
  memberNicknameResetRoute,
  memberProfileHideRoute,
  memberRectifyRoute,
  memberReverificationRoute,
  memberSessionsRevokeRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import type { AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom } from '../../admin-access';
import type { MemberActions } from '../application/member-actions';
import type { Actor } from '../application/member-actions-ports';

export interface MemberActionRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): every route answers 503. */
  actions?: MemberActions;
}

/**
 * `/admin/v1/members/*` non-sanction actions (MOD-05-API-04, [ADM A11]). Each route: the
 * permission, scoped (the member's scope is checked by the action, rule 2), an
 * `Idempotency-Key`, and the reason the body carries in the audit row.
 */
export const mountMemberActionRoutes = (router: Router, deps: MemberActionRoutesDeps): Router => {
  const { guards } = deps;
  const guarded = (method: 'PATCH' | 'POST', path: string, permission: string) =>
    router.on(
      method,
      path,
      guards.requireAdmin(permission, { scoped: true }),
      idempotent(deps.idempotency),
    );
  guarded('PATCH', '/members/:id', 'users.update');
  guarded('POST', '/members/:id/nickname/reset', 'users.update');
  guarded('POST', '/members/:id/content/clear', 'users.update');
  guarded('POST', '/members/:id/profile/hide', 'users.restrict');
  guarded('POST', '/members/:id/sessions/revoke', 'sessions.revoke');
  guarded('POST', '/members/sessions/revoke', 'sessions.revoke');
  guarded('POST', '/members/:id/grants', 'entitlements.grant');
  guarded('POST', '/members/:id/credits', 'entitlements.grant');
  guarded('POST', '/members/:id/reverification', 'users.reverify');

  const actionsOf = () => {
    if (!deps.actions) throw new ProblemError('dependency_unavailable');
    return deps.actions;
  };
  const actor = (c: Context<AppEnv>, permissionKey: string, reason: string) =>
    auditContextFrom(c, { permissionKey, reason }) as Actor;

  router.openapi(memberRectifyRoute, async (c) => {
    const { reason, ...change } = c.req.valid('json');
    const id = c.req.valid('param').id;
    return c.json(await actionsOf().rectify(actor(c, 'users.update', reason), id, change), 200);
  });

  router.openapi(memberReverificationRoute, async (c) => {
    const { reason, reason_code, note } = c.req.valid('json');
    const id = c.req.valid('param').id;
    const opened = await actionsOf().requestReverification(actor(c, 'users.reverify', reason), id, {
      reasonCode: reason_code,
      ...(note === undefined ? {} : { note }),
    });
    return c.json(opened, 201);
  });

  router.openapi(memberNicknameResetRoute, async (c) => {
    const { reason } = c.req.valid('json');
    const id = c.req.valid('param').id;
    return c.json(await actionsOf().resetNickname(actor(c, 'users.update', reason), id), 200);
  });

  router.openapi(memberContentClearRoute, async (c) => {
    const { reason, fields, reason_code } = c.req.valid('json');
    const id = c.req.valid('param').id;
    const done = await actionsOf().clearContent(
      actor(c, 'users.update', reason),
      id,
      fields,
      reason_code,
    );
    return c.json(done, 200);
  });

  router.openapi(memberProfileHideRoute, async (c) => {
    const { reason } = c.req.valid('json');
    const id = c.req.valid('param').id;
    return c.json(await actionsOf().hideProfile(actor(c, 'users.restrict', reason), id), 200);
  });

  router.openapi(memberSessionsRevokeRoute, async (c) => {
    const { reason } = c.req.valid('json');
    const id = c.req.valid('param').id;
    return c.json(await actionsOf().revokeSessions(actor(c, 'sessions.revoke', reason), id), 200);
  });

  router.openapi(memberBulkSessionsRevokeRoute, async (c) => {
    const { reason, member_ids } = c.req.valid('json');
    const done = await actionsOf().revokeSessionsBulk(
      actor(c, 'sessions.revoke', reason),
      member_ids,
    );
    return c.json(done, 200);
  });

  router.openapi(memberGrantCreateRoute, async (c) => {
    const { reason, plan, ends_at } = c.req.valid('json');
    const id = c.req.valid('param').id;
    const grant = await actionsOf().grant(
      actor(c, 'entitlements.grant', reason),
      id,
      plan,
      ends_at,
    );
    return c.json(grant, 201);
  });

  router.openapi(memberCreditCreateRoute, async (c) => {
    const { reason, days, credit_reason } = c.req.valid('json');
    const id = c.req.valid('param').id;
    const credit = await actionsOf().credit(
      actor(c, 'entitlements.grant', reason),
      id,
      days,
      credit_reason,
    );
    return c.json(credit, 201);
  });

  return router;
};
