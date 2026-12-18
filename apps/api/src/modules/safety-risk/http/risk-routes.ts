import {
  adminRiskBlocksRoute,
  adminRiskCrossBorderRoute,
  adminRiskDeviceBanRoute,
  adminRiskDeviceUnbanRoute,
  adminRiskDevicesRoute,
  adminRiskIdentityLinkReviewRoute,
  adminRiskIdentityLinksRoute,
  adminRiskIpsRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { expectedVersion, requireIfMatch, setETag } from '../../../platform/concurrency/if-match';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import {
  approvalAccepted,
  auditContextFrom,
  callerFrom,
  type ApprovalEngine,
  type Scope,
} from '../../admin-access';
import type { RiskActor, SafetyRisk } from '../application/ports';
import {
  CASES_CLAIM,
  CASES_READ,
  DEVICE_BAN_ACTION,
  DEVICE_UNBAN_ACTION,
  NETWORK_READ,
  USERS_BAN,
} from '../domain/risk';

// `/admin/v1` A17 risk views and device bans (MOD-09-API-09b, P-0499; plan §4.1; [ADM A17];
// TRX-289). The `cases.*` views run their permission as a scoped one and count only the admin's
// countries. `network.read` and `users.ban` need a global grant (403 otherwise): device
// and IP reputation is platform-wide, and a device ban spans countries (GAP-MOD09-71). A device
// ban or unban is always an approval request (202).

export interface RiskRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** The admin's scopes for a permission (`adminScopes`). */
  scopesOf: (adminId: string, permission: string) => Promise<Scope[]>;
  /** Absent (documents, tests of other modules): the read routes answer 503. */
  risk?: SafetyRisk;
  /** Absent: the ban and unban routes answer 503. */
  approvals?: Pick<ApprovalEngine, 'request'>;
}

const refuse = (refusal: { code: string; details?: unknown }): never => {
  throw new ProblemError(
    refusal.code as ConstructorParameters<typeof ProblemError>[0],
    refusal.details as ProblemDetails | undefined,
  );
};

export const mountRiskRoutes = (router: Router, deps: RiskRoutesDeps): Router => {
  const scoped = (permission: string) => deps.guards.requireAdmin(permission, { scoped: true });
  // A global-only permission runs scoped, and the route refuses any grant that is not global with
  // 403 `permission` (GAP-MOD09-71, coordinator 14 Dec 2026), rather than the pipeline's 404 for
  // an out-of-scope target: here no target is hidden, the action itself needs a global grant.
  const global = (permission: string) => [
    scoped(permission),
    createMiddleware<AppEnv>(async (c, next) => {
      const scopes = await deps.scopesOf(currentAdmin(c).adminId, permission);
      if (!scopes.some((scope) => scope.kind === 'global')) {
        throw new ProblemError('permission', { permission });
      }
      await next();
    }),
  ];
  router.on(
    'GET',
    ['/risk/cross-border', '/risk/identity-links', '/risk/blocks'],
    scoped(CASES_READ),
  );
  router.on(
    'PATCH',
    '/risk/identity-links/:id',
    scoped(CASES_CLAIM),
    requireIfMatch(),
    idempotent(deps.idempotency),
  );
  router.on('GET', ['/risk/devices', '/risk/ips'], ...global(NETWORK_READ));
  router.on(
    'POST',
    ['/risk/devices/:hash/ban', '/risk/devices/:hash/unban'],
    ...global(USERS_BAN),
    idempotent(deps.idempotency),
  );

  const service = (): SafetyRisk => {
    if (!deps.risk) throw new ProblemError('dependency_unavailable');
    return deps.risk;
  };
  const actor = async (
    c: Context<AppEnv>,
    permission: string,
    reason?: string,
  ): Promise<RiskActor> => {
    const admin = currentAdmin(c);
    return {
      context: auditContextFrom(c, { permissionKey: permission, reason }),
      adminId: admin.adminId,
      scopes: await deps.scopesOf(admin.adminId, permission),
    };
  };

  router.openapi(adminRiskCrossBorderRoute, async (c) =>
    c.json(
      (await service().crossBorder(await actor(c, CASES_READ), c.req.valid('query'))) as never,
      200,
    ),
  );

  router.openapi(adminRiskIdentityLinksRoute, async (c) =>
    c.json(
      (await service().identityLinks(await actor(c, CASES_READ), c.req.valid('query'))) as never,
      200,
    ),
  );

  router.openapi(adminRiskIdentityLinkReviewRoute, async (c) => {
    const risk = service();
    const input = c.req.valid('json');
    const written = await risk.reviewIdentityLink(
      await actor(c, CASES_CLAIM, input.reason),
      c.req.valid('param').id,
      input,
      expectedVersion(c),
    );
    setETag(c, written.version);
    return c.json(written.link as never, 200);
  });

  router.openapi(adminRiskBlocksRoute, async (c) =>
    c.json(
      (await service().blocks(await actor(c, CASES_READ), c.req.valid('query'))) as never,
      200,
    ),
  );

  router.openapi(adminRiskDevicesRoute, async (c) =>
    c.json((await service().devices(c.req.valid('query'))) as never, 200),
  );

  router.openapi(adminRiskIpsRoute, async (c) =>
    c.json((await service().ips(c.req.valid('query'))) as never, 200),
  );

  /** Asks for a ban or its lifting; 202 with the request, or the engine's refusal. */
  const ask = async (
    c: Context<AppEnv>,
    action: string,
    hash: string,
    change: Record<string, unknown>,
    reason: string,
  ) => {
    if (!deps.approvals) throw new ProblemError('dependency_unavailable');
    const admin = currentAdmin(c);
    const result = await deps.approvals.request(
      { caller: callerFrom(c), adminId: admin.adminId, sessionId: admin.sessionId },
      { action, targetId: hash, change, reason },
    );
    if (!result.ok) return refuse(result);
    return c.json(approvalAccepted(result) as never, 202);
  };

  router.openapi(adminRiskDeviceBanRoute, async (c) => {
    // The route factory types both verbs' bodies as one; the ban's schema requires `ban_reason`.
    const input = c.req.valid('json') as { ban_reason: string; reason: string };
    return ask(
      c,
      DEVICE_BAN_ACTION,
      c.req.valid('param').hash,
      { ban_reason: input.ban_reason },
      input.reason,
    );
  });

  router.openapi(adminRiskDeviceUnbanRoute, async (c) => {
    const input = c.req.valid('json');
    return ask(c, DEVICE_UNBAN_ACTION, c.req.valid('param').hash, {}, input.reason);
  });

  return router;
};
