import {
  adminReportDuplicateRoute,
  adminReportEvidenceRoute,
  adminReportGetRoute,
  adminReportListRoute,
  adminReportResolveRoute,
  adminReportTriageRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { expectedVersion, requireIfMatch, setETag } from '../../../platform/concurrency/if-match';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom, type Scope } from '../../admin-access';
import type { ReportActor, SafetyReports } from '../application/ports';
import { EVIDENCE_READ, REPORTS_ACTION, REPORTS_READ } from '../domain/reports';

// `/admin/v1` A14 reports (MOD-09-API-07, P-0491; plan §4.1, rules 15–18; [ADM A14]; TRX-283):
// list, triage, resolve, duplicate, and the frozen evidence. Each guard runs its permission as a
// scoped one (reason and step-up come from the permission's flags); the service matches the row
// against the admin's scopes (404 outside them) and lists filter by scope in the query.

export interface ReportRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** The admin's scopes for a permission (`adminScopes`). */
  scopesOf: (adminId: string, permission: string) => Promise<Scope[]>;
  /** Absent (documents, tests of other modules): every route answers 503. */
  reports?: SafetyReports;
}

export const mountReportRoutes = (router: Router, deps: ReportRoutesDeps): Router => {
  const guard = (permission: string) => deps.guards.requireAdmin(permission, { scoped: true });
  router.on('GET', ['/reports', '/reports/:id'], guard(REPORTS_READ));
  router.on(
    'PATCH',
    '/reports/:id',
    guard(REPORTS_ACTION),
    requireIfMatch(),
    idempotent(deps.idempotency),
  );
  router.on(
    'POST',
    ['/reports/:id/resolve', '/reports/:id/duplicate'],
    guard(REPORTS_ACTION),
    idempotent(deps.idempotency),
  );
  // Rule 17: no Idempotency-Key, so no response body is ever kept for a replay.
  router.on('POST', '/reports/:id/evidence', guard(EVIDENCE_READ));

  const service = (): SafetyReports => {
    if (!deps.reports) throw new ProblemError('dependency_unavailable');
    return deps.reports;
  };
  const actor = async (
    c: Context<AppEnv>,
    permission: string,
    reason?: string,
  ): Promise<ReportActor> => {
    const admin = currentAdmin(c);
    return {
      context: auditContextFrom(c, { permissionKey: permission, reason }),
      adminId: admin.adminId,
      scopes: await deps.scopesOf(admin.adminId, permission),
    };
  };

  router.openapi(adminReportListRoute, async (c) => {
    const reports = service();
    return c.json(
      (await reports.list(await actor(c, REPORTS_READ), c.req.valid('query'))) as never,
      200,
    );
  });

  router.openapi(adminReportGetRoute, async (c) => {
    const found = await service().get(await actor(c, REPORTS_READ), c.req.valid('param').id);
    setETag(c, found.version);
    return c.json(found.report as never, 200);
  });

  router.openapi(adminReportTriageRoute, async (c) => {
    const reports = service();
    const input = c.req.valid('json');
    const written = await reports.triage(
      await actor(c, REPORTS_ACTION, input.reason),
      c.req.valid('param').id,
      input,
      expectedVersion(c),
    );
    setETag(c, written.version);
    return c.json(written.report as never, 200);
  });

  router.openapi(adminReportResolveRoute, async (c) => {
    const reports = service();
    const input = c.req.valid('json');
    return c.json(
      (await reports.resolve(
        await actor(c, REPORTS_ACTION, input.reason),
        c.req.valid('param').id,
        input,
      )) as never,
      200,
    );
  });

  router.openapi(adminReportDuplicateRoute, async (c) => {
    const reports = service();
    const input = c.req.valid('json');
    return c.json(
      (await reports.duplicate(
        await actor(c, REPORTS_ACTION, input.reason),
        c.req.valid('param').id,
        input,
      )) as never,
      200,
    );
  });

  router.openapi(adminReportEvidenceRoute, async (c) => {
    const reports = service();
    const { reason } = c.req.valid('json');
    const who = await actor(c, EVIDENCE_READ, reason);
    // Rule 16: no evidence leaves without its audit row. Anything but a refusal (the audit write
    // or the read failing) answers 503 with no body of evidence (coordinator, 14 Dec 2026).
    const view = await reports
      .openEvidence(who, c.req.valid('param').id)
      .catch((error: unknown) => {
        if (error instanceof ProblemError) throw error;
        throw new ProblemError('dependency_unavailable');
      });
    return c.json(view as never, 200, { 'Cache-Control': 'no-store' });
  });

  return router;
};
