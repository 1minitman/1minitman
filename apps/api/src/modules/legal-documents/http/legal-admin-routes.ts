import {
  adminLegalAcceptanceRoute,
  adminLegalCreateRoute,
  adminLegalDiffRoute,
  adminLegalListRoute,
  adminLegalNativeReviewRoute,
  adminLegalPatchRoute,
  adminLegalPublishRoute,
} from '@1minitman/contracts/routes';
import { currentAdmin, requireAnyAdmin, type AdminGuards } from '../../../platform/auth';
import { expectedVersion, requireIfMatch, setETag } from '../../../platform/concurrency';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import {
  approvalAccepted,
  auditContextFrom,
  type ApprovalEngine,
  type AuditContext,
} from '../../admin-access';
import type { LegalRepository, Refusal } from '../application/ports';
import { LEGAL_PUBLISH_ACTION } from '../infrastructure/legal-publish-executor';

// `/admin/v1/legal` (MOD-16-API-01; MOD-16 plan §4.1 admin table, rules 1–9 and 23; [ADM A30];
// TRX-360). Legal documents are not country-scoped (no country on the row), so every guard is
// global. Drafts under `content.manage`; publishing is an approval request under `legal.publish`
// (its seeded `requires_reauth` makes the guard ask for a fresh step-up); acceptance under
// `privacy.requests` or `analytics.read`, counts only. The native review of a pcm or fr draft
// (MOD-16-API-01b; GAP-MOD16-18) under `content.review`, as help articles record theirs.

const MANAGE = 'content.manage';
const PUBLISH = 'legal.publish';
const REVIEW = 'content.review';
/** `privacy.requests` last: it is the route's documented permission (`requireAnyAdmin`). */
const ACCEPTANCE = ['analytics.read', 'privacy.requests'] as const;

export interface LegalAdminDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): every route refuses with 503. */
  repository?: LegalRepository;
  approvals?: Pick<ApprovalEngine, 'request'>;
}

const down = (): Promise<never> => Promise.reject(new ProblemError('dependency_unavailable'));
const unwiredRepository: LegalRepository = {
  list: down,
  create: down,
  update: down,
  nativeReview: down,
  diff: down,
  acceptance: down,
};
const unwiredApprovals: Pick<ApprovalEngine, 'request'> = { request: down };

const refuse = (refusal: Omit<Refusal, 'ok'>): never => {
  throw new ProblemError(refusal.code, refusal.details as ProblemDetails | undefined);
};

export const mountLegalAdminRoutes = (router: Router, deps: LegalAdminDeps): Router => {
  const { guards } = deps;
  const repository = deps.repository ?? unwiredRepository;
  const approvals = deps.approvals ?? unwiredApprovals;
  const write = idempotent(deps.idempotency);

  router.on('GET', ['/legal', '/legal/:id/diff'], guards.requireAdmin(MANAGE));
  router.on('POST', '/legal', guards.requireAdmin(MANAGE), write);
  router.on('PATCH', '/legal/:id', guards.requireAdmin(MANAGE), requireIfMatch(), write);
  router.on('POST', '/legal/:id/native-review', guards.requireAdmin(REVIEW), write);
  router.on('POST', '/legal/:id/publish', guards.requireAdmin(PUBLISH), write);
  router.on('GET', '/legal/:id/acceptance', requireAnyAdmin(guards, ACCEPTANCE));

  router.openapi(adminLegalListRoute, async (c) => {
    const { kind, locale, ...page } = c.req.valid('query');
    return c.json(
      await repository.list({
        ...page,
        ...(kind ? { kind } : {}),
        ...(locale ? { locale } : {}),
      }),
      200,
    );
  });

  router.openapi(adminLegalCreateRoute, async (c) => {
    const { reason, ...values } = c.req.valid('json');
    const result = await repository.create(
      auditContextFrom(c, { permissionKey: MANAGE, reason }),
      values,
    );
    if (!result.ok) return refuse(result);
    setETag(c, result.value.etag);
    return c.json(result.value, 201);
  });

  router.openapi(adminLegalPatchRoute, async (c) => {
    const id = c.req.valid('param').id.toLowerCase();
    const { reason, ...changes } = c.req.valid('json');
    if (Object.keys(changes).length === 0) {
      return refuse({
        code: 'validation',
        details: { errors: [{ path: '', code: 'required', message: 'Nothing to change' }] },
      });
    }
    const result = await repository.update(
      auditContextFrom(c, { permissionKey: MANAGE, reason }),
      id,
      expectedVersion(c),
      changes,
    );
    if (!result.ok) return refuse(result);
    setETag(c, result.value.etag);
    return c.json(result.value, 200);
  });

  router.openapi(adminLegalNativeReviewRoute, async (c) => {
    const id = c.req.valid('param').id.toLowerCase();
    const { reason } = c.req.valid('json');
    const result = await repository.nativeReview(
      auditContextFrom(c, { permissionKey: REVIEW, reason }),
      id,
    );
    if (!result.ok) return refuse(result);
    setETag(c, result.value.etag);
    return c.json(result.value, 200);
  });

  router.openapi(adminLegalDiffRoute, async (c) => {
    const id = c.req.valid('param').id.toLowerCase();
    const result = await repository.diff(id, c.req.valid('query').against?.toLowerCase());
    if (!result.ok) return refuse(result);
    return c.json(result.value, 200);
  });

  router.openapi(adminLegalPublishRoute, async (c) => {
    const id = c.req.valid('param').id.toLowerCase();
    const { reason, approver_id } = c.req.valid('json');
    const admin = currentAdmin(c);
    // The route's own context is always an admin's: the guard put one in place.
    const context = auditContextFrom(c, { permissionKey: PUBLISH }) as Extract<
      AuditContext,
      { actorKind: 'admin' }
    >;
    const caller = {
      ip: context.ip ?? null,
      userAgent: context.userAgent ?? null,
      requestId: context.requestId,
    };
    const result = await approvals.request(
      { caller, adminId: admin.adminId, sessionId: admin.sessionId },
      {
        action: LEGAL_PUBLISH_ACTION,
        targetId: id,
        change: { status: 'published' },
        reason,
        ...(approver_id ? { approverId: approver_id } : {}),
      },
    );
    if (!result.ok) return refuse(result);
    return c.json(approvalAccepted(result), 202);
  });

  router.openapi(adminLegalAcceptanceRoute, async (c) => {
    const result = await repository.acceptance(c.req.valid('param').id.toLowerCase());
    if (!result.ok) return refuse(result);
    return c.json(result.value, 200);
  });

  return router;
};
