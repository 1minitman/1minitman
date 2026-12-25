import {
  adminBroadcastCancelRoute,
  adminBroadcastCreateRoute,
  adminBroadcastEstimateRoute,
  adminBroadcastGetRoute,
  adminBroadcastListRoute,
  adminBroadcastPatchRoute,
  adminBroadcastScheduleRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { expectedVersion, requireIfMatch, setETag } from '../../../platform/concurrency';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { approvalAccepted, auditContextFrom, type ApprovalEngine } from '../../admin-access';
import {
  BadBroadcastCursorError,
  BROADCAST_SCHEDULE_ACTION,
  estimateIsFresh,
} from '../domain/broadcasts';
import type { BroadcastScheduleChange } from '../infrastructure/broadcast-executors';
import type { BroadcastRepository, Refusal } from '../infrastructure/broadcast-repository';

// `/admin/v1/broadcasts` (MOD-11-API-05a; plan §4, [ADM A26]; rules 15–17; GAP-MOD11-27 to
// -35). Drafts, estimates and reads under `notifications.templates`; scheduling (an approval
// request through MOD-01's engine) and cancelling under `notifications.broadcast`.

const DRAFTS = 'notifications.templates';
const SENDS = 'notifications.broadcast';

export interface BroadcastAdminDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): every route refuses with 503. */
  repository?: BroadcastRepository;
  approvals?: Pick<ApprovalEngine, 'request' | 'cancel'>;
  now?: () => Date;
  /** `notifications.broadcast_estimate_max_age_minutes`, read per schedule (P-1008); else 15. */
  estimateMaxAgeMinutes?: () => Promise<number>;
}

const down = (): Promise<never> => Promise.reject(new ProblemError('dependency_unavailable'));
const unwiredRepository: BroadcastRepository = {
  list: down,
  get: down,
  create: down,
  update: down,
  estimate: down,
  cancel: down,
};
const unwiredApprovals: Pick<ApprovalEngine, 'request' | 'cancel'> = {
  request: down,
  cancel: down,
};

const refuse = (refusal: Omit<Refusal, 'ok'>): never => {
  throw new ProblemError(refusal.code, refusal.details as ProblemDetails | undefined);
};
const fieldRefusal = (path: string, message: string) =>
  refuse({ code: 'validation', details: { errors: [{ path, code: 'invalid_format', message }] } });

/** The broadcast as the answer, its version as the `ETag` (If-Match on PATCH). */
const reply = <S extends 200 | 201>(
  c: Context<AppEnv>,
  row: Record<string, unknown>,
  status: S,
) => {
  const { version_token: token, ...broadcast } = row;
  if (typeof token === 'string') setETag(c, token);
  return c.json(broadcast as never, status);
};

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

export const mountBroadcastAdminRoutes = (router: Router, deps: BroadcastAdminDeps): Router => {
  const { guards } = deps;
  const repository = deps.repository ?? unwiredRepository;
  const approvals = deps.approvals ?? unwiredApprovals;
  const now = deps.now ?? (() => new Date());
  const write = idempotent(deps.idempotency);

  router.on('GET', ['/broadcasts', '/broadcasts/:id'], guards.requireAdmin(DRAFTS));
  router.on(
    'POST',
    ['/broadcasts', '/broadcasts/:id/estimate'],
    guards.requireAdmin(DRAFTS),
    write,
  );
  router.on('PATCH', '/broadcasts/:id', guards.requireAdmin(DRAFTS), requireIfMatch(), write);
  router.on(
    'POST',
    ['/broadcasts/:id/schedule', '/broadcasts/:id/cancel'],
    guards.requireAdmin(SENDS),
    write,
  );

  router.openapi(adminBroadcastListRoute, async (c) => {
    try {
      return c.json((await repository.list(c.req.valid('query'))) as never, 200);
    } catch (error) {
      if (error instanceof BadBroadcastCursorError) return fieldRefusal('cursor', error.message);
      throw error;
    }
  });

  router.openapi(adminBroadcastGetRoute, async (c) => {
    const found = await repository.get(c.req.valid('param').id);
    if (!found) return refuse({ code: 'not_found' });
    return reply(c, found, 200);
  });

  router.openapi(adminBroadcastCreateRoute, async (c) => {
    const { reason, ...values } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: DRAFTS, reason });
    const result = await repository.create(context, currentAdmin(c).adminId, values);
    if (!result.ok) return refuse(result);
    return reply(c, result.value, 201);
  });

  router.openapi(adminBroadcastPatchRoute, async (c) => {
    const { reason, ...changes } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: DRAFTS, reason });
    const version = expectedVersion(c);
    const result = await repository.update(context, c.req.valid('param').id, version, changes);
    if (!result.ok) return refuse(result);
    return reply(c, result.value, 200);
  });

  router.openapi(adminBroadcastEstimateRoute, async (c) => {
    const context = auditContextFrom(c, { permissionKey: DRAFTS });
    const result = await repository.estimate(context, c.req.valid('param').id);
    if (!result.ok) return refuse(result);
    return reply(c, result.value, 200);
  });

  router.openapi(adminBroadcastScheduleRoute, async (c) => {
    const { id } = c.req.valid('param');
    const { reason, approver_id } = c.req.valid('json');
    const found = await repository.get(id);
    if (!found) return refuse({ code: 'not_found' });
    if (found.status !== 'draft') {
      return refuse({
        code: 'illegal_state',
        details: { detail: `The broadcast is ${String(found.status)}; only a draft is scheduled.` },
      });
    }
    const estimate = found.estimate as BroadcastScheduleChange['estimate'] | null;
    // Rule 15 and GAP-MOD11-33: the approver sees a fresh estimate.
    const maxAge = deps.estimateMaxAgeMinutes ? await deps.estimateMaxAgeMinutes() : undefined;
    if (!estimateIsFresh(estimate?.computed_at, now(), maxAge)) {
      return refuse({
        code: 'illegal_state',
        details: { detail: 'Estimate the broadcast again: its estimate is missing or stale.' },
      });
    }
    if (found.scheduled_for !== null && new Date(found.scheduled_for as string) <= now()) {
      return fieldRefusal('scheduled_for', 'The send time has passed; change it or clear it');
    }
    const change: BroadcastScheduleChange = {
      name: found.name as string,
      category_key: found.category_key as string,
      channels: found.channels as BroadcastScheduleChange['channels'],
      audience: found.audience as BroadcastScheduleChange['audience'],
      template_code: (found.template_code as string | null) ?? null,
      content: (found.content as BroadcastScheduleChange['content']) ?? null,
      deep_link: (found.deep_link as string | null) ?? null,
      scheduled_for: (found.scheduled_for as string | null) ?? null,
      estimate: estimate!,
    };
    const result = await approvals.request(actorOf(c, SENDS), {
      action: BROADCAST_SCHEDULE_ACTION,
      targetId: id,
      change,
      reason,
      ...(approver_id ? { approverId: approver_id } : {}),
    });
    if (!result.ok) return refuse(result);
    return c.json(approvalAccepted(result), 202);
  });

  router.openapi(adminBroadcastCancelRoute, async (c) => {
    const { reason } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: SENDS, reason });
    const result = await repository.cancel(context, c.req.valid('param').id);
    if (!result.ok) return refuse(result);
    const { broadcast, approval } = result.value;
    // The requester's own open request is withdrawn too (GAP-MOD11-34). Anyone else's stays
    // until it expires, and approving it is refused: the broadcast no longer waits on it.
    if (approval && approval.requestedBy === currentAdmin(c).adminId) {
      await approvals.cancel(actorOf(c, SENDS), approval.id);
    }
    return reply(c, broadcast, 200);
  });

  return router;
};
