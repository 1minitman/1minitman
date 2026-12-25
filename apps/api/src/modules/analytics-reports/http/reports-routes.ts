import {
  adminAnalyticsExportRoute,
  adminAnalyticsReportCreateRoute,
  adminAnalyticsReportDeleteRoute,
  adminAnalyticsReportPatchRoute,
  adminAnalyticsReportRoute,
  adminAnalyticsReportsListRoute,
  adminAnalyticsScheduleCreateRoute,
  adminAnalyticsScheduleDeleteRoute,
  adminAnalyticsSchedulePatchRoute,
  adminAnalyticsSchedulesListRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom, exportItem, type Scope } from '../../admin-access';
import {
  ANALYTICS_EXPORT,
  REPORTS_MANAGE,
  REPORTS_READ,
  SCHEDULES_MANAGE,
  type AnalyticsReports,
  type ReportsActor,
} from '../application/reports';

// `/admin/v1/analytics/reports` and `/analytics/schedules` (A34; MOD-18-API-05, P-0955).

export interface ReportsRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): every route answers 503. */
  reports?: AnalyticsReports;
  /** The admin's scopes for a permission (`adminScopes`): an export keeps them (P-0965). */
  scopesOf?: (adminId: string, permission: string) => Promise<Scope[]>;
}

export const mountReportsRoutes = (router: Router, deps: ReportsRoutesDeps): Router => {
  const read = deps.guards.requireAdmin(REPORTS_READ);
  const manage = deps.guards.requireAdmin(REPORTS_MANAGE);
  const schedules = deps.guards.requireAdmin(SCHEDULES_MANAGE);
  const once = idempotent(deps.idempotency);
  router.on('GET', ['/analytics/reports', '/analytics/reports/:id'], read);
  router.on('POST', '/analytics/reports', manage, once);
  router.on(['PATCH', 'DELETE'], '/analytics/reports/:id', manage, once);
  router.on('GET', '/analytics/schedules', schedules);
  router.on('POST', '/analytics/schedules', schedules, once);
  router.on(['PATCH', 'DELETE'], '/analytics/schedules/:id', schedules, once);
  router.on(
    'POST',
    '/analytics/exports',
    deps.guards.requireAdmin(ANALYTICS_EXPORT, { scoped: true }),
    once,
  );

  const service = (): AnalyticsReports => {
    if (!deps.reports) throw new ProblemError('dependency_unavailable');
    return deps.reports;
  };
  const actor = (c: Context<AppEnv>, permission: string, reason?: string): ReportsActor => ({
    context: auditContextFrom(c, { permissionKey: permission, ...(reason ? { reason } : {}) }),
    adminId: currentAdmin(c).adminId,
  });

  router.openapi(adminAnalyticsReportsListRoute, async (c) =>
    c.json({ items: await service().reports(currentAdmin(c).adminId) } as never, 200),
  );
  router.openapi(adminAnalyticsReportRoute, async (c) =>
    c.json(
      (await service().openReport(currentAdmin(c).adminId, c.req.valid('param').id)) as never,
      200,
    ),
  );
  router.openapi(adminAnalyticsReportCreateRoute, async (c) =>
    c.json(
      (await service().createReport(actor(c, REPORTS_MANAGE), c.req.valid('json'))) as never,
      201,
    ),
  );
  router.openapi(adminAnalyticsReportPatchRoute, async (c) =>
    c.json(
      (await service().updateReport(
        actor(c, REPORTS_MANAGE),
        c.req.valid('param').id,
        c.req.valid('json'),
      )) as never,
      200,
    ),
  );
  router.openapi(adminAnalyticsReportDeleteRoute, async (c) => {
    await service().deleteReport(actor(c, REPORTS_MANAGE), c.req.valid('param').id);
    return c.body(null, 204);
  });

  router.openapi(adminAnalyticsSchedulesListRoute, async (c) =>
    c.json({ items: await service().schedules(c.req.valid('query').report_id) } as never, 200),
  );
  router.openapi(adminAnalyticsScheduleCreateRoute, async (c) => {
    const { reason, ...input } = c.req.valid('json');
    return c.json(
      (await service().createSchedule(actor(c, SCHEDULES_MANAGE, reason), input)) as never,
      201,
    );
  });
  router.openapi(adminAnalyticsSchedulePatchRoute, async (c) => {
    const { reason, ...input } = c.req.valid('json');
    return c.json(
      (await service().updateSchedule(
        actor(c, SCHEDULES_MANAGE, reason),
        c.req.valid('param').id,
        input,
      )) as never,
      200,
    );
  });
  router.openapi(adminAnalyticsScheduleDeleteRoute, async (c) => {
    const { reason } = c.req.valid('json');
    await service().deleteSchedule(actor(c, SCHEDULES_MANAGE, reason), c.req.valid('param').id);
    return c.body(null, 204);
  });
  // P-0965: the tab's CSV, with the admin's export scopes (rule 13).
  router.openapi(adminAnalyticsExportRoute, async (c) => {
    const { reason, ...input } = c.req.valid('json');
    if (!deps.scopesOf) throw new ProblemError('dependency_unavailable');
    const admin = currentAdmin(c).adminId;
    const row = await service().queueExport(
      actor(c, ANALYTICS_EXPORT, reason),
      await deps.scopesOf(admin, ANALYTICS_EXPORT),
      input,
    );
    return c.json(exportItem(row) as never, 202);
  });
  return router;
};
