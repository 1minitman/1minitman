import {
  adminPrivacyExportRetryRoute,
  adminPrivacyExportsRoute,
  adminPrivacyRequestExportRoute,
} from '@1minitman/contracts/routes';
import type { AdminGuards } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom } from '../../admin-access';
import type { AdminExportStore, AdminExportWrite } from '../application/ports';
import { EXPORTS_PERMISSION } from '../domain/exports';

// A36 Exports (MOD-16-API-03; plan §4.1 admin table; [ADM A36]; TRX-063; TRX-411; coordinator
// rulings of 16 Dec 2026, Q2–Q4): `GET /admin/v1/privacy/exports`, the export of a privacy
// request, and the retry of a failed build. `privacy.requests` is global only, so the guard is not
// scoped; its seeded `requires_reauth` makes the guard ask for a fresh step-up. Each write takes a
// reason and an `Idempotency-Key` and is audited; the read is not.

export interface AdminExportRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): every route answers 503 after its guard. */
  store?: AdminExportStore;
}

const answer = (result: AdminExportWrite) => {
  if (!result.ok) {
    throw new ProblemError(result.code, result.detail ? { detail: result.detail } : {});
  }
  return result;
};

export const mountAdminExportRoutes = (router: Router, deps: AdminExportRoutesDeps): Router => {
  const need = () => {
    if (!deps.store) throw new ProblemError('dependency_unavailable');
    return deps.store;
  };
  const guard = deps.guards.requireAdmin(EXPORTS_PERMISSION);
  const write = idempotent(deps.idempotency);

  router.on('GET', '/privacy/exports', guard);
  router.on('POST', '/privacy/requests/:id/export', guard, write);
  router.on('POST', '/privacy/exports/:id/retry', guard, write);

  router.openapi(adminPrivacyExportsRoute, async (c) => {
    const { status, limit, cursor } = c.req.valid('query');
    return c.json(
      await need().list({
        limit,
        ...(status ? { status } : {}),
        ...(cursor ? { cursor } : {}),
      }),
      200,
    );
  });

  router.openapi(adminPrivacyRequestExportRoute, async (c) => {
    const store = need();
    const id = c.req.valid('param').id.toLowerCase();
    const { reason } = c.req.valid('json');
    const result = answer(
      await store.createForRequest(
        auditContextFrom(c, { permissionKey: EXPORTS_PERMISSION, reason }),
        id,
      ),
    );
    return result.created ? c.json(result.value, 201) : c.json(result.value, 200);
  });

  router.openapi(adminPrivacyExportRetryRoute, async (c) => {
    const store = need();
    const id = c.req.valid('param').id.toLowerCase();
    const { reason } = c.req.valid('json');
    const result = answer(
      await store.retry(auditContextFrom(c, { permissionKey: EXPORTS_PERMISSION, reason }), id),
    );
    return c.json(result.value, 200);
  });

  return router;
};
