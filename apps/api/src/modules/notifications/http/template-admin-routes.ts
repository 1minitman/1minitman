import {
  adminTemplateCreateRoute,
  adminTemplateGetRoute,
  adminTemplateListRoute,
  adminTemplatePatchRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { expectedVersion, requireIfMatch, setETag } from '../../../platform/concurrency';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { approvalAccepted, auditContextFrom, type ApprovalEngine } from '../../admin-access';
import { BadCursorError, patchKind, templateProblem } from '../domain/templates';
import { REQUIRED_CHANNELS_ACTION } from '../infrastructure/template-executors';
import type { Refusal, TemplateRepository } from '../infrastructure/template-repository';

// `/admin/v1/templates` (MOD-11-API-04a; plan §4, [ADM A25]; TRX-152). Reads and direct edits
// under `notifications.templates`, each write with a reason; a change of `required_channels` is
// an approval request through MOD-01's engine (GAP-MOD11-17).

const PERMISSION = 'notifications.templates';

export interface TemplateAdminDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): every route refuses with 503. */
  repository?: TemplateRepository;
  approvals?: Pick<ApprovalEngine, 'request'>;
}

const down = (): Promise<never> => Promise.reject(new ProblemError('dependency_unavailable'));
const unwiredRepository: TemplateRepository = { list: down, get: down, create: down, update: down };
const unwiredApprovals: Pick<ApprovalEngine, 'request'> = { request: down };

const refuse = (refusal: Omit<Refusal, 'ok'>): never => {
  throw new ProblemError(refusal.code, refusal.details as ProblemDetails | undefined);
};
const fieldRefusal = (path: string, message: string) =>
  refuse({ code: 'validation', details: { errors: [{ path, code: 'invalid_format', message }] } });

export const mountTemplateAdminRoutes = (router: Router, deps: TemplateAdminDeps): Router => {
  const { guards } = deps;
  const repository = deps.repository ?? unwiredRepository;
  const approvals = deps.approvals ?? unwiredApprovals;
  const write = idempotent(deps.idempotency);

  router.on('GET', ['/templates', '/templates/:code'], guards.requireAdmin(PERMISSION));
  router.on('POST', '/templates', guards.requireAdmin(PERMISSION), write);
  router.on('PATCH', '/templates/:code', guards.requireAdmin(PERMISSION), requireIfMatch(), write);

  router.openapi(adminTemplateListRoute, async (c) => {
    try {
      return c.json((await repository.list(c.req.valid('query'))) as never, 200);
    } catch (error) {
      if (error instanceof BadCursorError) return fieldRefusal('cursor', error.message);
      throw error;
    }
  });

  router.openapi(adminTemplateGetRoute, async (c) => {
    const found = await repository.get(c.req.valid('param').code);
    if (!found) return refuse({ code: 'not_found' });
    setETag(c, String(found.version));
    return c.json(found as never, 200);
  });

  router.openapi(adminTemplateCreateRoute, async (c) => {
    const { reason, ...values } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: PERMISSION, reason });
    const result = await repository.create(context, values);
    if (!result.ok) return refuse(result);
    setETag(c, String(result.value.version));
    return c.json(result.value as never, 201);
  });

  const ask = async (
    c: Context<AppEnv>,
    code: string,
    requiredChannels: string[],
    body: { reason: string; approver_id?: string | undefined },
  ) => {
    const admin = currentAdmin(c);
    const context = auditContextFrom(c, { permissionKey: PERMISSION });
    const caller =
      context.actorKind === 'admin'
        ? {
            ip: context.ip ?? null,
            userAgent: context.userAgent ?? null,
            requestId: context.requestId,
          }
        : { ip: null, userAgent: null };
    const result = await approvals.request(
      { caller, adminId: admin.adminId, sessionId: admin.sessionId },
      {
        action: REQUIRED_CHANNELS_ACTION,
        targetId: code,
        change: { required_channels: requiredChannels },
        reason: body.reason,
        ...(body.approver_id ? { approverId: body.approver_id } : {}),
      },
    );
    if (!result.ok) return refuse(result);
    return c.json(approvalAccepted(result), 202);
  };

  router.openapi(adminTemplatePatchRoute, async (c) => {
    const { code } = c.req.valid('param');
    const { reason, approver_id, ...changes } = c.req.valid('json');
    const version = expectedVersion(c);
    const kind = patchKind(changes);
    if (kind === 'empty') return fieldRefusal('', 'Nothing to change');
    if (kind === 'mixed') {
      return fieldRefusal(
        'required_channels',
        'Send required_channels on its own: a change of it needs an approval',
      );
    }
    if (kind === 'approval') {
      const found = await repository.get(code);
      if (!found) return refuse({ code: 'not_found' });
      if (String(found.version) !== version) {
        return refuse({
          code: 'precondition_failed',
          details: { detail: 'The template changed since it was read.' },
        });
      }
      const requiredChannels = changes.required_channels!;
      const problem = templateProblem({
        category_key: found.category_key as string,
        channels: found.channels as string[],
        required_channels: requiredChannels,
        bypass_quiet_hours: found.bypass_quiet_hours as boolean,
      });
      if (problem) return fieldRefusal(problem.path, problem.message);
      return (await ask(c, code, requiredChannels, { reason, approver_id })) as never;
    }
    const context = auditContextFrom(c, { permissionKey: PERMISSION, reason });
    const result = await repository.update(context, code, version, changes);
    if (!result.ok) return refuse(result);
    setETag(c, String(result.value.version));
    return c.json(result.value as never, 200) as never;
  });

  return router;
};
