import {
  adminMacroCreateRoute,
  adminMacroDeleteRoute,
  adminMacroListRoute,
  adminMacroPatchRoute,
  adminSanctionReasonCreateRoute,
  adminSanctionReasonListRoute,
  adminSanctionReasonPatchRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, requireAnyAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { expectedVersion, requireIfMatch, setETag } from '../../../platform/concurrency';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { approvalAccepted, auditContextFrom, type ApprovalEngine } from '../../admin-access';
import type { RequestApproval, SafetyCatalogue } from '../application/catalogue';
import { MACROS_MANAGE, SANCTIONS_MANAGE } from '../domain/catalogue';

// `/admin/v1/sanctions/reasons` (A17) and `/admin/v1/macros` (A14) (MOD-09-API-09c, P-0501;
// TRX-290). Reason codes under `sanctions.manage`, every change an approval request (202); macros
// read under `cases.read` or `macros.manage` (P-0819) and changed under `macros.manage`, each
// change audited.

const CASES_READ = 'cases.read';

export interface CatalogueRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent: every route answers 503. */
  catalogue?: SafetyCatalogue;
  /** The MOD-01 approval engine; absent, reason changes answer 503. */
  approvals?: Pick<ApprovalEngine, 'request'>;
}

export const mountCatalogueRoutes = (router: Router, deps: CatalogueRoutesDeps): Router => {
  const sanctions = deps.guards.requireAdmin(SANCTIONS_MANAGE);
  const macros = deps.guards.requireAdmin(MACROS_MANAGE);
  router.on('GET', '/sanctions/reasons', sanctions);
  router.on('POST', '/sanctions/reasons', sanctions, idempotent(deps.idempotency));
  router.on(
    'PATCH',
    '/sanctions/reasons/:code',
    sanctions,
    requireIfMatch(),
    idempotent(deps.idempotency),
  );
  // P-0819: the safety macros page lists them under macros.manage too (either one; cases.read
  // last, the route's documented permission: requireAnyAdmin answers the last refusal).
  router.on('GET', '/macros', requireAnyAdmin(deps.guards, [MACROS_MANAGE, CASES_READ]));
  router.on('POST', '/macros', macros, idempotent(deps.idempotency));
  router.on('PATCH', '/macros/:id', macros, requireIfMatch(), idempotent(deps.idempotency));
  router.on('DELETE', '/macros/:id', macros, idempotent(deps.idempotency));

  const service = (): SafetyCatalogue => {
    if (!deps.catalogue) throw new ProblemError('dependency_unavailable');
    return deps.catalogue;
  };
  const asker =
    (c: Context<AppEnv>): RequestApproval =>
    async (input) => {
      const approvals = deps.approvals;
      if (!approvals) throw new ProblemError('dependency_unavailable');
      const admin = currentAdmin(c);
      const context = auditContextFrom(c, { permissionKey: 'approvals.request' });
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
        input,
      );
      if (!result.ok) {
        throw new ProblemError(result.code, result.details as ProblemDetails | undefined);
      }
      return approvalAccepted(result);
    };
  const audited = (c: Context<AppEnv>, reason?: string) =>
    auditContextFrom(c, { permissionKey: MACROS_MANAGE, ...(reason ? { reason } : {}) });

  router.openapi(adminSanctionReasonListRoute, async (c) => {
    const catalogue = service();
    return c.json({ items: await catalogue.reasons() } as never, 200);
  });

  router.openapi(adminSanctionReasonCreateRoute, async (c) => {
    const catalogue = service();
    return c.json((await catalogue.createReason(c.req.valid('json'), asker(c))) as never, 202);
  });

  router.openapi(adminSanctionReasonPatchRoute, async (c) => {
    const catalogue = service();
    const accepted = await catalogue.updateReason(
      c.req.valid('param').code,
      expectedVersion(c),
      c.req.valid('json'),
      asker(c),
    );
    return c.json(accepted as never, 202);
  });

  router.openapi(adminMacroListRoute, async (c) => {
    const catalogue = service();
    return c.json({ items: await catalogue.macros.list(c.req.valid('query')) } as never, 200);
  });

  router.openapi(adminMacroCreateRoute, async (c) => {
    const catalogue = service();
    const input = c.req.valid('json');
    const made = await catalogue.macros.create(audited(c, input.reason), input);
    setETag(c, made.updated_at);
    return c.json(made as never, 201);
  });

  router.openapi(adminMacroPatchRoute, async (c) => {
    const catalogue = service();
    const input = c.req.valid('json');
    const changed = await catalogue.macros.update(
      audited(c, input.reason),
      c.req.valid('param').id,
      expectedVersion(c),
      input,
    );
    setETag(c, changed.updated_at);
    return c.json(changed as never, 200);
  });

  router.openapi(adminMacroDeleteRoute, async (c) => {
    const catalogue = service();
    await catalogue.macros.remove(audited(c, c.req.valid('json').reason), c.req.valid('param').id);
    return c.body(null, 204);
  });

  return router;
};
