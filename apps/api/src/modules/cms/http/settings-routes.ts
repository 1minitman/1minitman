import {
  adminCmsRedirectCreateRoute,
  adminCmsRedirectDeleteRoute,
  adminCmsRedirectListRoute,
  adminCmsRedirectPatchRoute,
  adminCmsSettingPutRoute,
  adminCmsSettingsListRoute,
} from '@1minitman/contracts/routes';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { expectedVersion, requireIfMatch, setETag } from '../../../platform/concurrency';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import {
  approvalAccepted,
  auditContextFrom,
  callerFrom,
  type ApprovalEngine,
} from '../../admin-access';
import { needsApproval } from '../domain/settings';
import { isCursorInstant, type Row, type StoreResult } from '../infrastructure/cms-store';
import type { CmsSettingsStore, RedirectQuery } from '../infrastructure/settings-store';

/*
 * `/admin/v1/cms/settings` and `/cms/redirects` [ADM A28] (MOD-15-API-04, P-0579; TRX-364), all
 * under `site_settings.manage`, which requires a reason.
 */

const PERMISSION = 'site_settings.manage';

export interface CmsSettingsAdminDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): every route refuses with 503. */
  store?: CmsSettingsStore;
  approvals?: Pick<ApprovalEngine, 'request'>;
}

const down = (): Promise<never> => Promise.reject(new ProblemError('dependency_unavailable'));
const unwired: CmsSettingsStore = {
  listSettings: down,
  settingTag: down,
  pendingApprovalId: down,
  putSetting: down,
  listRedirects: down,
  createRedirect: down,
  patchRedirect: down,
  deleteRedirect: down,
};

const settle = <T>(result: StoreResult<T>): T => {
  if (result.ok) return result.value;
  throw new ProblemError(result.code, {
    ...(result.detail ? { detail: result.detail } : {}),
    ...(result.errors ? { errors: result.errors } : {}),
  } as ProblemDetails);
};

/** A row id in a cursor. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const decodeAfter = (cursor: string | undefined): RedirectQuery['after'] => {
  if (!cursor) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      l?: unknown;
      v?: unknown;
    };
    if (parsed.l === 'redirects' && Array.isArray(parsed.v) && parsed.v.length === 2) {
      const [createdAt, id] = parsed.v as unknown[];
      // Checked here, so a forged cursor is a 422 and never reaches the timestamptz cast (#574).
      if (
        typeof createdAt === 'string' &&
        isCursorInstant(createdAt) &&
        typeof id === 'string' &&
        UUID.test(id)
      ) {
        return { createdAt, id };
      }
    }
  } catch {
    // Refused below.
  }
  throw new ProblemError('validation', {
    errors: [{ path: 'cursor', code: 'invalid_format', message: 'Not a cursor of this list' }],
  });
};

export const mountCmsSettingsAdminRoutes = (router: Router, deps: CmsSettingsAdminDeps): Router => {
  const { guards } = deps;
  const store = deps.store ?? unwired;
  const approvals = deps.approvals ?? { request: down };
  const write = idempotent(deps.idempotency);
  const guard = guards.requireAdmin(PERMISSION);

  router.on('GET', '/cms/settings', guard);
  router.openapi(adminCmsSettingsListRoute, async (c) =>
    c.json({ items: await store.listSettings() } as never, 200),
  );

  router.on('PUT', '/cms/settings/:key', guard, requireIfMatch(), write);
  router.openapi(adminCmsSettingPutRoute, async (c) => {
    const { key } = c.req.valid('param');
    const body = c.req.valid('json') as { value: unknown; reason: string; approver_id?: string };
    if (needsApproval(key)) {
      // A change of what the caller read: the tag first, then the request (rule 14).
      const tag = await store.settingTag(key);
      if (tag === null) throw new ProblemError('not_found');
      if (tag !== expectedVersion(c)) {
        throw new ProblemError('precondition_failed', {
          detail: 'The resource changed since it was read.',
        });
      }
      // One request per key at a time. Two made at the same instant can both pass; the second
      // to be approved then finds the value changed (409 approval_target_changed).
      if ((await store.pendingApprovalId(key)) !== null) {
        throw new ProblemError('already_requested', {
          detail: 'A change of this key is waiting for approval.',
        });
      }
      const admin = currentAdmin(c);
      const result = await approvals.request(
        { caller: callerFrom(c), adminId: admin.adminId, sessionId: admin.sessionId },
        {
          action: 'cms.settings.update',
          targetId: key,
          change: { value: body.value },
          reason: body.reason,
          ...(body.approver_id ? { approverId: body.approver_id } : {}),
        },
      );
      if (!result.ok)
        throw new ProblemError(result.code, result.details as ProblemDetails | undefined);
      return c.json(approvalAccepted(result) as never, 202);
    }
    const context = auditContextFrom(c, { permissionKey: PERMISSION, reason: body.reason });
    const row = settle(await store.putSetting(context, key, expectedVersion(c), body.value));
    setETag(c, String(row.etag));
    return c.json(row as never, 200);
  });

  router.on('GET', '/cms/redirects', guard);
  router.openapi(adminCmsRedirectListRoute, async (c) => {
    const query = c.req.valid('query') as {
      limit: number;
      cursor?: string;
      source?: string;
      from_path?: string;
    };
    const page = await store.listRedirects({
      limit: query.limit,
      after: decodeAfter(query.cursor),
      ...(query.source ? { source: query.source } : {}),
      ...(query.from_path ? { fromPath: query.from_path } : {}),
    });
    return c.json(
      {
        items: page.items,
        next_cursor: page.nextCursor,
        prev_cursor: null,
        has_more: page.nextCursor !== null,
      } as never,
      200,
    );
  });

  router.on('POST', '/cms/redirects', guard, write);
  router.openapi(adminCmsRedirectCreateRoute, async (c) => {
    const { reason, ...input } = c.req.valid('json') as Row & { reason: string };
    const context = auditContextFrom(c, { permissionKey: PERMISSION, reason });
    const row = settle(await store.createRedirect(context, input));
    setETag(c, String(row.etag));
    return c.json(row as never, 201);
  });

  router.on('PATCH', '/cms/redirects/:id', guard, requireIfMatch(), write);
  router.openapi(adminCmsRedirectPatchRoute, async (c) => {
    const { reason, ...fields } = c.req.valid('json') as Row & { reason: string };
    const context = auditContextFrom(c, { permissionKey: PERMISSION, reason });
    const row = settle(
      await store.patchRedirect(context, c.req.valid('param').id, expectedVersion(c), fields),
    );
    setETag(c, String(row.etag));
    return c.json(row as never, 200);
  });

  router.on('DELETE', '/cms/redirects/:id', guard, requireIfMatch(), write);
  router.openapi(adminCmsRedirectDeleteRoute, async (c) => {
    const { reason } = c.req.valid('json') as { reason: string };
    const context = auditContextFrom(c, { permissionKey: PERMISSION, reason });
    settle(await store.deleteRedirect(context, c.req.valid('param').id, expectedVersion(c)));
    return c.body(null, 204);
  });

  return router;
};
