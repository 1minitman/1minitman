import {
  adminAnnouncementCreateRoute,
  adminAnnouncementGetRoute,
  adminAnnouncementListRoute,
  adminAnnouncementPatchRoute,
} from '@1minitman/contracts/routes';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { expectedVersion, requireIfMatch, setETag } from '../../../platform/concurrency';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { approvalAccepted, auditContextFrom, type ApprovalEngine } from '../../admin-access';
import {
  announcementPatchKind,
  BadAnnouncementCursorError,
  isEveryone,
} from '../domain/announcements';
import {
  announcementBody,
  type AnnouncementRepository,
  type Refusal,
} from '../infrastructure/announcement-repository';
import { PUBLISH_ACTION } from '../infrastructure/announcement-executors';

// `/admin/v1/announcements` (MOD-11-API-05c; plan §4, [ADM A26], rule 18; GAP-MOD11-41 to -48).
// Reads and writes under `announcements.manage`, each write with a reason. Publishing to every
// member is an approval request through MOD-01's engine; every other write is direct.

const PERMISSION = 'announcements.manage';

export interface AnnouncementAdminDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): every route refuses with 503. */
  repository?: AnnouncementRepository;
  approvals?: Pick<ApprovalEngine, 'request'>;
}

const down = (): Promise<never> => Promise.reject(new ProblemError('dependency_unavailable'));
const unwiredRepository: AnnouncementRepository = {
  list: down,
  get: down,
  create: down,
  update: down,
  publish: down,
  end: down,
};
const unwiredApprovals: Pick<ApprovalEngine, 'request'> = { request: down };

const refuse = (refusal: Omit<Refusal, 'ok'>): never => {
  throw new ProblemError(refusal.code, refusal.details as ProblemDetails | undefined);
};
const fieldRefusal = (path: string, message: string) =>
  refuse({ code: 'validation', details: { errors: [{ path, code: 'invalid_format', message }] } });

export const mountAnnouncementAdminRoutes = (
  router: Router,
  deps: AnnouncementAdminDeps,
): Router => {
  const { guards } = deps;
  const repository = deps.repository ?? unwiredRepository;
  const approvals = deps.approvals ?? unwiredApprovals;
  const write = idempotent(deps.idempotency);

  router.on('GET', ['/announcements', '/announcements/:id'], guards.requireAdmin(PERMISSION));
  router.on('POST', '/announcements', guards.requireAdmin(PERMISSION), write);
  router.on(
    'PATCH',
    '/announcements/:id',
    guards.requireAdmin(PERMISSION),
    requireIfMatch(),
    write,
  );

  router.openapi(adminAnnouncementListRoute, async (c) => {
    try {
      return c.json((await repository.list(c.req.valid('query'))) as never, 200);
    } catch (error) {
      if (error instanceof BadAnnouncementCursorError) return fieldRefusal('cursor', error.message);
      throw error;
    }
  });

  router.openapi(adminAnnouncementGetRoute, async (c) => {
    const found = await repository.get(c.req.valid('param').id);
    if (!found) return refuse({ code: 'not_found' });
    setETag(c, found.etag as string);
    return c.json(announcementBody(found) as never, 200);
  });

  router.openapi(adminAnnouncementCreateRoute, async (c) => {
    const { reason, ...values } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: PERMISSION, reason });
    const result = await repository.create(context, values);
    if (!result.ok) return refuse(result);
    setETag(c, result.value.etag as string);
    return c.json(announcementBody(result.value) as never, 201);
  });

  router.openapi(adminAnnouncementPatchRoute, async (c) => {
    const { id } = c.req.valid('param');
    const { reason, approver_id, ...changes } = c.req.valid('json');
    const etag = expectedVersion(c);
    const kind = announcementPatchKind(changes);
    if (kind === 'empty') return fieldRefusal('', 'Nothing to change');
    if (kind === 'mixed') return fieldRefusal('status', 'Send a status change on its own');
    const context = auditContextFrom(c, { permissionKey: PERMISSION, reason });
    const done = (result: Awaited<ReturnType<AnnouncementRepository['update']>>) => {
      if (!result.ok) return refuse(result);
      setETag(c, result.value.etag as string);
      return c.json(announcementBody(result.value) as never, 200) as never;
    };
    if (kind === 'fields') return done(await repository.update(context, id, etag, changes));
    if (kind === 'end') return done(await repository.end(context, id, etag));

    // Publishing: at once for a narrowed audience; for every member, a request (rule 18).
    const found = await repository.get(id);
    if (!found) return refuse({ code: 'not_found' });
    if (found.etag !== etag) {
      return refuse({
        code: 'precondition_failed',
        details: { detail: 'The announcement changed since it was read.' },
      });
    }
    if (!isEveryone(found.audience as Record<string, unknown>)) {
      return done(await repository.publish(context, id, etag));
    }
    const admin = currentAdmin(c);
    const audit = auditContextFrom(c, { permissionKey: PERMISSION });
    const caller =
      audit.actorKind === 'admin'
        ? { ip: audit.ip ?? null, userAgent: audit.userAgent ?? null, requestId: audit.requestId }
        : { ip: null, userAgent: null };
    const result = await approvals.request(
      { caller, adminId: admin.adminId, sessionId: admin.sessionId },
      {
        action: PUBLISH_ACTION,
        targetId: id,
        change: { status: 'published', etag },
        reason,
        ...(approver_id ? { approverId: approver_id } : {}),
      },
    );
    if (!result.ok) return refuse(result);
    return c.json(approvalAccepted(result), 202) as never;
  });

  return router;
};
