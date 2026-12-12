import {
  adminBadgeClaimNextRoute,
  adminBadgeClaimRoute,
  adminBadgeDecideRoute,
  adminBadgeDetailRoute,
  adminBadgeQaRoute,
  adminBadgeQaVerdictRoute,
  adminBadgeQueueRoute,
  adminBadgeReleaseRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import {
  ADMIN_PIPELINE,
  currentAdmin,
  type AdminAuthPorts,
  type AdminCheck,
  type AdminGuards,
} from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { clientIp } from '../../../platform/rate-limit';
import { auditContextFrom, callerFrom, scopeAllows, type Scope } from '../../admin-access';
import type { BanAuthority, BadgeActor } from '../application/review-ports';
import type { AlsoBanContext, BadgeReview } from '../application/review-service';

// `/admin/v1` A12 (MOD-06-API-07; plan §4.1 admin rows, rules 13–19, [ADM A12]; TRX-026 for the
// detail and the QA verdict). `badges.review` is a scoped permission: each handler matches the
// application against the admin's scopes (404 outside them), and lists filter by scope in the
// query.

const PERMISSION = 'badges.review';
/** Rule 16's ban is A11's: asked only by an admin who holds it now (coordinator, 12 Dec 2026). */
const BAN_PERMISSION = 'users.ban';

export interface BadgeRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** The admin's scopes for a permission (`adminScopes`); absent, none (wired with `review`). */
  scopesOf?: (adminId: string, permission: string) => Promise<Scope[]>;
  /**
   * The admin pipeline's checks (`AdminAccess.ports`), run for `users.ban` as the guard runs them
   * before "Also ban" is asked. Absent: no ban is asked (cause `permission`).
   */
  adminChecks?: Omit<AdminAuthPorts, 'session'>;
  /** Absent (documents, tests of other modules): every route answers 503. */
  review?: BadgeReview;
}

/**
 * Whether the signed-in admin holds `permission` now: the guard's steps after the session
 * (status, permission, scope, IP, re-auth), in its order; null, or the first refusal's code.
 */
const pipelineRefusal = async (
  c: Context<AppEnv>,
  checks: Omit<AdminAuthPorts, 'session'>,
  permission: string,
): Promise<string | null> => {
  const input = {
    principal: currentAdmin(c),
    permission,
    scoped: true,
    request: {
      method: c.req.method,
      path: c.req.path,
      headers: c.req.raw.headers,
      ip: clientIp(c),
    },
  };
  for (const step of ADMIN_PIPELINE) {
    const result = await (checks[step] as AdminCheck)(input);
    if (!result.allow) return result.code;
  }
  return null;
};

export const mountBadgeAdminRoutes = (router: Router, deps: BadgeRoutesDeps): Router => {
  const read = deps.guards.requireAdmin(PERMISSION, { scoped: true });
  router.on('GET', '/badges/*', read);
  router.on(
    'POST',
    [
      '/badges/claim-next',
      '/badges/:id/claim',
      '/badges/:id/release',
      '/badges/:id/decide',
      '/badges/qa/:case_id/verdict',
    ],
    read,
    idempotent(deps.idempotency),
  );

  const service = (): BadgeReview => {
    if (!deps.review) throw new ProblemError('dependency_unavailable');
    return deps.review;
  };
  const actor = async (c: Context<AppEnv>, reason?: string): Promise<BadgeActor> => {
    const admin = currentAdmin(c);
    return {
      context: auditContextFrom(c, { permissionKey: PERMISSION, reason }),
      adminId: admin.adminId,
      scopes: (await deps.scopesOf?.(admin.adminId, PERMISSION)) ?? [],
    };
  };
  const alsoBan = (c: Context<AppEnv>): AlsoBanContext => {
    const admin = currentAdmin(c);
    const authority: BanAuthority = async (member) => {
      if (!deps.adminChecks) return 'permission';
      const refused = await pipelineRefusal(c, deps.adminChecks, BAN_PERMISSION);
      // Held, but not for this member's country: no ban is asked (rule 2 keeps it a 404 there).
      if (refused) return refused === 'not_found' ? 'permission' : refused;
      const scopes = (await deps.scopesOf?.(admin.adminId, BAN_PERMISSION)) ?? [];
      return scopeAllows(scopes, { country: member.country }, admin.adminId) ? null : 'permission';
    };
    return {
      approvalActor: { caller: callerFrom(c), adminId: admin.adminId, sessionId: admin.sessionId },
      authority,
    };
  };

  // The two lists before the detail: `/badges/{id}` would take their paths.
  router.openapi(adminBadgeQueueRoute, async (c) => {
    const review = service();
    return c.json(await review.queue(await actor(c), c.req.valid('query')), 200);
  });

  router.openapi(adminBadgeQaRoute, async (c) => {
    const review = service();
    return c.json(await review.qa(await actor(c), c.req.valid('query')), 200);
  });

  router.openapi(adminBadgeDetailRoute, async (c) => {
    const review = service();
    return c.json(await review.detail(await actor(c), c.req.valid('param').id), 200);
  });

  router.openapi(adminBadgeClaimNextRoute, async (c) => {
    const review = service();
    return c.json(await review.claimNext(await actor(c)), 200);
  });

  router.openapi(adminBadgeClaimRoute, async (c) => {
    const review = service();
    return c.json(await review.claim(await actor(c), c.req.valid('param').id), 200);
  });

  router.openapi(adminBadgeReleaseRoute, async (c) => {
    const review = service();
    return c.json(await review.release(await actor(c), c.req.valid('param').id), 200);
  });

  router.openapi(adminBadgeDecideRoute, async (c) => {
    const review = service();
    const input = c.req.valid('json');
    return c.json(
      await review.decide(
        await actor(c, input.reason),
        c.req.valid('param').id,
        input,
        input.also_ban ? alsoBan(c) : undefined,
      ),
      200,
    );
  });

  router.openapi(adminBadgeQaVerdictRoute, async (c) => {
    const review = service();
    const input = c.req.valid('json');
    return c.json(
      await review.verdict(await actor(c, input.reason), c.req.valid('param').case_id, input),
      200,
    );
  });

  return router;
};
