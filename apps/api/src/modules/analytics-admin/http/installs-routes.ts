import { adminInstallsImportRoute } from '@1minitman/contracts/routes';
import type { AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom } from '../../admin-access';
import type { InstallsImport } from '../infrastructure/installs-store';

// `/admin/v1/analytics/installs/import` (MOD-18-API-07, P-0980, TRX-755): the A34 installs CSV
// under `analytics.schedules.manage`, with its reason and an idempotency key. `no-store`.

export const INSTALLS_IMPORT_PERMISSION = 'analytics.schedules.manage';

export interface InstallsRoutesDeps {
  guards: AdminGuards;
  /** Absent (documents, tests of other modules): the route answers 503 after its guard. */
  installs?: InstallsImport;
  idempotency?: IdempotencyStore;
}

export const mountInstallsRoutes = (router: Router, deps: InstallsRoutesDeps): Router => {
  router.on(
    'POST',
    '/analytics/installs/import',
    deps.guards.requireAdmin(INSTALLS_IMPORT_PERMISSION),
    ...(deps.idempotency ? [idempotent(deps.idempotency)] : []),
  );
  router.openapi(adminInstallsImportRoute, async (c) => {
    const body = c.req.valid('json');
    if (!deps.installs || !deps.idempotency) throw new ProblemError('dependency_unavailable');
    const context = auditContextFrom(c, {
      permissionKey: INSTALLS_IMPORT_PERMISSION,
      reason: body.reason,
    });
    const counts = await deps.installs.importCsv(context, {
      fileName: body.file_name,
      csv: body.csv,
    });
    c.header('Cache-Control', 'no-store');
    return c.json(counts, 200);
  });
  return router;
};
