import {
  adminAppVersionCreateRoute,
  adminAppVersionListRoute,
  adminAppVersionPreviewRoute,
  adminFlagCreateRoute,
  adminFlagGetRoute,
  adminFlagListRoute,
  adminFlagOverrideDeleteRoute,
  adminFlagOverrideListRoute,
  adminFlagOverridePutRoute,
  adminFlagPatchRoute,
  adminMaintenanceCancelRoute,
  adminMaintenanceCreateRoute,
  adminMaintenanceListRoute,
  adminRemoteConfigGetRoute,
  adminRemoteConfigListRoute,
  adminRemoteConfigPutRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { expectedVersion, requireIfMatch, setETag } from '../../../platform/concurrency';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import type { AdminEventInput } from '../../../platform/realtime';
import { approvalAccepted, auditContextFrom, type ApprovalEngine } from '../../admin-access';
import { BadCursorError, flagPatchKind, remoteValueProblem } from '../domain/config-admin';
import {
  CONFIG_CHANGED_EVENT,
  type ConfigAdminRepository,
  type Refusal,
} from '../infrastructure/config-admin-repository';
import { REMOTE_CONFIG_PERMISSIONS, remoteUpdateAction } from '../infrastructure/config-executors';

// `/admin/v1/config/*` (MOD-02-API-05; plan §4.1, rules 4–11; GAP-MOD02-18 to GAP-MOD02-22,
// TRX-133). Flags, remote config and maintenance windows change through the MOD-01 approval
// engine in every environment; a kill switch turned off, member overrides, app versions and
// ending a window are written at once, each in one audited transaction.

export interface ConfigAdminDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): every route refuses with 503. */
  repository?: ConfigAdminRepository;
  approvals?: Pick<ApprovalEngine, 'request'>;
  /** Sends one event to one admin's live tabs; absent, nothing is sent. */
  publishToAdmin?: (adminId: string, event: AdminEventInput) => Promise<void>;
  /** Drops the shared flag snapshot (`cfg:flags`) after a kill, so it is off within a request. */
  dropFlagCache?: () => Promise<void>;
}

const down = (): Promise<never> => Promise.reject(new ProblemError('dependency_unavailable'));
const unwiredRepository: ConfigAdminRepository = {
  listFlags: down,
  getFlag: down,
  killFlag: down,
  listOverrides: down,
  putOverride: down,
  deleteOverride: down,
  listRemote: down,
  getRemote: down,
  listVersions: down,
  preview: down,
  createVersion: down,
  listWindows: down,
  cancelWindow: down,
};
const unwiredApprovals: Pick<ApprovalEngine, 'request'> = { request: down };

const refuse = (refusal: Omit<Refusal, 'ok'>): never => {
  throw new ProblemError(refusal.code, refusal.details as ProblemDetails | undefined);
};
const fieldRefusal = (path: string, message: string) =>
  refuse({
    code: 'validation',
    details: { errors: [{ path, code: 'invalid_format', message }] },
  });
const stale = () =>
  refuse({
    code: 'precondition_failed',
    details: { detail: 'The resource changed since it was read.' },
  });

/** A cursor that does not belong to the list is a field error on `cursor`. */
const paged = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof BadCursorError) return fieldRefusal('cursor', error.message);
    throw error;
  }
};

export const mountConfigAdminRoutes = (router: Router, deps: ConfigAdminDeps): Router => {
  const { guards } = deps;
  const repository = deps.repository ?? unwiredRepository;
  const approvals = deps.approvals ?? unwiredApprovals;
  const write = idempotent(deps.idempotency);

  const ask = async (
    c: Context<AppEnv>,
    input: { action: string; targetId: string | null; change: unknown },
    body: { reason: string; approver_id?: string | undefined },
  ) => {
    const admin = currentAdmin(c);
    // The caller details, as the audit context of this request has them.
    const context = auditContextFrom(c, { permissionKey: 'config.flags' });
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
        ...input,
        reason: body.reason,
        ...(body.approver_id ? { approverId: body.approver_id } : {}),
      },
    );
    if (!result.ok) return refuse(result);
    return c.json(approvalAccepted(result), 202);
  };

  /**
   * Rule 6: a remote-config change needs the row's own `permission_key`. The session is checked
   * first; a row that cannot be read falls back to `config.remote`, and the handler answers.
   */
  const remotePermission = createMiddleware<AppEnv>(async (c, next) => {
    const row = await repository.getRemote(c.req.param('key') ?? '').catch(() => null);
    const permission = (row?.permission_key as string | undefined) ?? 'config.remote';
    return guards.requireAdmin(permission)(c, next);
  });

  // ---- Flags ---------------------------------------------------------------------------------
  router.on('GET', ['/config/flags', '/config/flags/:key'], guards.requireAdmin('config.flags'));
  router.on('GET', '/config/flags/:key/overrides', guards.requireAdmin('config.flags'));
  router.on('POST', '/config/flags', guards.requireAdmin('config.flags'), write);
  router.on(
    'PATCH',
    '/config/flags/:key',
    guards.requireAdmin('config.flags'),
    requireIfMatch(),
    write,
  );
  router.on(
    ['PUT', 'DELETE'],
    '/config/flags/:key/overrides/:user_id',
    guards.requireAdmin('config.flags'),
    write,
  );

  router.openapi(adminFlagListRoute, async (c) =>
    c.json((await paged(() => repository.listFlags(c.req.valid('query')))) as never, 200),
  );

  router.openapi(adminFlagGetRoute, async (c) => {
    const found = await repository.getFlag(c.req.valid('param').key);
    if (!found) return refuse({ code: 'not_found' });
    setETag(c, found.etag);
    return c.json(found.flag as never, 200);
  });

  router.openapi(adminFlagCreateRoute, async (c) => {
    const { reason, approver_id, ...change } = c.req.valid('json');
    if (await repository.getFlag(change.key)) {
      return refuse({ code: 'duplicate', details: { detail: 'a flag has this key' } });
    }
    return (await ask(
      c,
      { action: 'config.flag.create', targetId: change.key, change },
      { reason, approver_id },
    )) as never;
  });

  router.openapi(adminFlagPatchRoute, async (c) => {
    const { key } = c.req.valid('param');
    const { reason, approver_id, ...changes } = c.req.valid('json');
    const etag = expectedVersion(c);
    const found = await repository.getFlag(key);
    if (!found) return refuse({ code: 'not_found' });
    if (found.etag !== etag) return stale();
    const flag = found.flag as { is_kill_switch: boolean; enabled: boolean };
    if (flagPatchKind(flag, changes) === 'approval') {
      return (await ask(
        c,
        { action: 'config.flag.update', targetId: key, change: changes },
        { reason, approver_id },
      )) as never;
    }
    // Rule 7: a kill switch turned off runs at once; reason and re-auth only (GAP-MOD02-19).
    const context = auditContextFrom(c, { permissionKey: 'config.flags', reason });
    const result = await repository.killFlag(context, key, etag);
    if (!result.ok) return refuse(result);
    const { flag: killed, etag: next, superAdmins } = result.value;
    await Promise.allSettled([
      deps.dropFlagCache?.(),
      ...superAdmins.map((adminId) =>
        deps.publishToAdmin?.(adminId, {
          type: CONFIG_CHANGED_EVENT,
          data: { kind: 'flag', key, enabled: false, killed: true },
          permission: null,
        }),
      ),
    ]);
    setETag(c, next);
    return c.json(killed as never, 200) as never;
  });

  router.openapi(adminFlagOverrideListRoute, async (c) => {
    const result = await paged(() =>
      repository.listOverrides(c.req.valid('param').key, c.req.valid('query')),
    );
    if (!result) return refuse({ code: 'not_found' });
    return c.json(result as never, 200);
  });

  router.openapi(adminFlagOverridePutRoute, async (c) => {
    const { key, user_id: userId } = c.req.valid('param');
    const { enabled, reason } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: 'config.flags', reason });
    const result = await repository.putOverride(context, key, userId, enabled);
    if (!result.ok) return refuse(result);
    return c.json(result.value as never, 200);
  });

  router.openapi(adminFlagOverrideDeleteRoute, async (c) => {
    const { key, user_id: userId } = c.req.valid('param');
    const { reason } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: 'config.flags', reason });
    const result = await repository.deleteOverride(context, key, userId);
    if (!result.ok) return refuse(result);
    return c.body(null, 204);
  });

  // ---- Remote config -------------------------------------------------------------------------
  router.on('GET', ['/config/remote', '/config/remote/:key'], guards.requireAdmin('config.remote'));
  router.on(
    'PUT',
    '/config/remote/:key',
    guards.requireAdminSession(),
    remotePermission,
    requireIfMatch(),
    write,
  );

  router.openapi(adminRemoteConfigListRoute, async (c) =>
    c.json((await paged(() => repository.listRemote(c.req.valid('query')))) as never, 200),
  );

  router.openapi(adminRemoteConfigGetRoute, async (c) => {
    const row = await repository.getRemote(c.req.valid('param').key);
    if (!row) return refuse({ code: 'not_found' });
    setETag(c, String(row.version));
    return c.json(row as never, 200);
  });

  router.openapi(adminRemoteConfigPutRoute, async (c) => {
    const { key } = c.req.valid('param');
    const { value, reason, approver_id } = c.req.valid('json');
    const row = await repository.getRemote(key);
    if (!row) return refuse({ code: 'not_found' });
    if (String(row.version) !== expectedVersion(c)) return stale();
    const problem = remoteValueProblem(row as never, value);
    if (problem) return fieldRefusal('value', problem);
    const permission = row.permission_key as string;
    if (!(REMOTE_CONFIG_PERMISSIONS as readonly string[]).includes(permission)) {
      // A permission no executor serves: a deployment fault, not the admin's.
      return refuse({ code: 'dependency_unavailable' });
    }
    return (await ask(
      c,
      { action: remoteUpdateAction(permission), targetId: key, change: { value } },
      { reason, approver_id },
    )) as never;
  });

  // ---- App versions --------------------------------------------------------------------------
  router.on(
    'GET',
    ['/config/app-versions', '/config/app-versions/preview'],
    guards.requireAdmin('config.app_versions'),
  );
  router.on('POST', '/config/app-versions', guards.requireAdmin('config.app_versions'), write);

  router.openapi(adminAppVersionListRoute, async (c) =>
    c.json((await paged(() => repository.listVersions(c.req.valid('query')))) as never, 200),
  );

  router.openapi(adminAppVersionPreviewRoute, async (c) => {
    const { platform, min_supported: min, latest } = c.req.valid('query');
    const preview = await repository.preview(platform, min, latest);
    return c.json(
      { platform, min_supported: min, latest, window_days: 30, ...preview } as never,
      200,
    );
  });

  router.openapi(adminAppVersionCreateRoute, async (c) => {
    const { reason, ...values } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: 'config.app_versions', reason });
    const result = await repository.createVersion(context, values);
    if (!result.ok) return refuse(result);
    const created = result.value as { platform: string; min_supported: string; latest: string };
    const preview = await repository.preview(
      created.platform,
      created.min_supported,
      created.latest,
    );
    return c.json(
      {
        version: created,
        preview: {
          platform: created.platform,
          min_supported: created.min_supported,
          latest: created.latest,
          window_days: 30,
          ...preview,
        },
      } as never,
      201,
    );
  });

  // ---- Maintenance ---------------------------------------------------------------------------
  router.on('GET', '/config/maintenance', guards.requireAdmin('config.maintenance'));
  router.on(
    'POST',
    ['/config/maintenance', '/config/maintenance/:id/cancel'],
    guards.requireAdmin('config.maintenance'),
    write,
  );

  router.openapi(adminMaintenanceListRoute, async (c) =>
    c.json((await paged(() => repository.listWindows(c.req.valid('query')))) as never, 200),
  );

  router.openapi(adminMaintenanceCreateRoute, async (c) => {
    const { reason, approver_id, ...change } = c.req.valid('json');
    return (await ask(
      c,
      { action: 'config.maintenance.start', targetId: null, change },
      { reason, approver_id },
    )) as never;
  });

  router.openapi(adminMaintenanceCancelRoute, async (c) => {
    const { id } = c.req.valid('param');
    const { reason } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: 'config.maintenance', reason });
    const result = await repository.cancelWindow(context, id);
    if (!result.ok) return refuse(result);
    return c.json(result.value as never, 200);
  });

  return router;
};
