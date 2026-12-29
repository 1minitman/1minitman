import {
  adminBetaInviteRevokeRoute,
  adminWaitlistCountsRoute,
  adminWaitlistExportRoute,
  adminWaitlistInviteRoute,
  adminWaitlistListRoute,
  adminWaitlistNotifyLaunchRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { approvalAccepted, auditContextFrom, type ApprovalEngine } from '../../admin-access';
import {
  BadWaitlistCursorError,
  WAITLIST_EXPORT_ACTION,
  WAITLIST_LAUNCH_ACTION,
  type WaitlistAdminStore,
} from '../infrastructure/waitlist-admin';

// `/admin/v1/cms/waitlist` and `/admin/v1/cms/beta-invites` (MOD-15-API-08b, P-0645; TRX-428;
// [ADM A29]; rule 19). Reads under `content.manage`; the export under `newsletter.export` and the
// launch message under `notifications.broadcast`, each through a second admin's approval; invites
// under `waitlist.invite`.

const READS = 'content.manage';
const EXPORTS = 'newsletter.export';
const LAUNCHES = 'notifications.broadcast';
const INVITES = 'waitlist.invite';

export interface WaitlistAdminDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): every route refuses with 503. */
  store?: WaitlistAdminStore;
  approvals?: Pick<ApprovalEngine, 'request'>;
}

const down = (): Promise<never> => Promise.reject(new ProblemError('dependency_unavailable'));
const unwiredStore: WaitlistAdminStore = { list: down, counts: down, invite: down, revoke: down };

const actorOf = (c: Context<AppEnv>, permissionKey: string) => {
  const admin = currentAdmin(c);
  const context = auditContextFrom(c, { permissionKey });
  const caller =
    context.actorKind === 'admin'
      ? {
          ip: context.ip ?? null,
          userAgent: context.userAgent ?? null,
          requestId: context.requestId,
        }
      : { ip: null, userAgent: null };
  return { caller, adminId: admin.adminId, sessionId: admin.sessionId };
};

export const mountWaitlistAdminRoutes = (router: Router, deps: WaitlistAdminDeps): Router => {
  const { guards } = deps;
  const store = deps.store ?? unwiredStore;
  const approvals = deps.approvals ?? { request: down };
  const write = idempotent(deps.idempotency);
  const request = async (
    c: Context<AppEnv>,
    permissionKey: string,
    input: { action: string; targetId: string | null; change: unknown },
    body: { reason: string; approver_id?: string | undefined },
  ) => {
    const result = await approvals.request(actorOf(c, permissionKey), {
      ...input,
      reason: body.reason,
      ...(body.approver_id ? { approverId: body.approver_id } : {}),
    });
    if (!result.ok)
      throw new ProblemError(result.code, result.details as ProblemDetails | undefined);
    return approvalAccepted(result);
  };

  router.on('GET', ['/cms/waitlist', '/cms/waitlist/counts'], guards.requireAdmin(READS));
  router.on('POST', '/cms/waitlist/export', guards.requireAdmin(EXPORTS), write);
  router.on('POST', '/cms/waitlist/notify-launch', guards.requireAdmin(LAUNCHES), write);
  router.on(
    'POST',
    ['/cms/waitlist/:id/invite', '/cms/beta-invites/:id/revoke'],
    guards.requireAdmin(INVITES),
    write,
  );

  router.openapi(adminWaitlistListRoute, async (c) => {
    try {
      return c.json((await store.list(c.req.valid('query'))) as never, 200);
    } catch (error) {
      if (error instanceof BadWaitlistCursorError) {
        throw new ProblemError('validation', {
          errors: [{ path: 'cursor', code: 'invalid_format', message: error.message }],
        });
      }
      throw error;
    }
  });

  router.openapi(adminWaitlistCountsRoute, async (c) =>
    c.json((await store.counts(c.req.valid('query'))) as never, 200),
  );

  router.openapi(adminWaitlistExportRoute, async (c) => {
    const { filters, format, include_unsubscribed, ...body } = c.req.valid('json');
    return c.json(
      await request(
        c,
        EXPORTS,
        {
          action: WAITLIST_EXPORT_ACTION,
          targetId: null,
          change: { filters, format, include_unsubscribed },
        },
        body,
      ),
      202,
    );
  });

  router.openapi(adminWaitlistNotifyLaunchRoute, async (c) => {
    const { city_id, ...body } = c.req.valid('json');
    return c.json(
      await request(
        c,
        LAUNCHES,
        { action: WAITLIST_LAUNCH_ACTION, targetId: String(city_id), change: { city_id } },
        body,
      ),
      202,
    );
  });

  router.openapi(adminWaitlistInviteRoute, async (c) => {
    const { reason } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: INVITES, reason });
    const invite = await store.invite(context, c.req.valid('param').id, currentAdmin(c).adminId);
    return c.json(invite, 201);
  });

  router.openapi(adminBetaInviteRevokeRoute, async (c) => {
    const { reason } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: INVITES, reason });
    return c.json(await store.revoke(context, c.req.valid('param').id), 200);
  });

  return router;
};
