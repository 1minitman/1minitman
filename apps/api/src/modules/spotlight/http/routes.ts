import {
  adminSpotlightCancelRoute,
  adminSpotlightListRoute,
  adminSpotlightSkipRoute,
  spotlightOptOutRoute,
  spotlightViewRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom, scopeAllows, type Scope } from '../../admin-access';
import type { SpotlightAdminStore, SpotlightScopeTarget } from '../application/admin';
import type { SpotlightMemberService } from '../application/spotlight';
import { SPOTLIGHT_PERMISSION, type AdminTurnChange } from '../domain/spotlight';

// `GET /v1/spotlight`, `PUT /v1/me/spotlight` and `/admin/v1/spotlight*` (MOD-07-API-08, P-0434).

const down = (): Promise<never> => Promise.reject(new ProblemError('dependency_unavailable'));

export const mountSpotlightMemberRoutes = (
  router: Router,
  deps: { guards: MemberGuards; service?: SpotlightMemberService },
): Router => {
  const service = deps.service ?? { view: down, setOptOut: down };
  router.on('GET', '/spotlight', deps.guards.requireMember());
  router.on('PUT', '/me/spotlight', deps.guards.requireMember());
  router.openapi(spotlightViewRoute, async (c) =>
    c.json((await service.view(currentMember(c).memberId)) as never, 200),
  );
  router.openapi(spotlightOptOutRoute, async (c) => {
    const { opt_out } = c.req.valid('json');
    return c.json(await service.setOptOut(currentMember(c).memberId, opt_out), 200);
  });
  return router;
};

export interface SpotlightAdminDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): every route refuses with 503. */
  store?: SpotlightAdminStore;
  /** The scopes the admin holds `spotlight.manage` in (`adminScopes`). */
  scopesOf?: (adminId: string) => Promise<Scope[]>;
}

export const mountSpotlightAdminRoutes = (router: Router, deps: SpotlightAdminDeps): Router => {
  const store: SpotlightAdminStore = deps.store ?? {
    city: down,
    list: down,
    turn: down,
    change: down,
  };
  const scopesOf = deps.scopesOf ?? down;
  const write = idempotent(deps.idempotency);
  const guard = deps.guards.requireAdmin(SPOTLIGHT_PERMISSION, { scoped: true });

  /** Outside every scope reads as missing, so scope cannot be probed (MOD-01 rule 2). */
  const inScope = async (c: Context<AppEnv>, target: SpotlightScopeTarget | null) => {
    const { adminId } = currentAdmin(c);
    if (!target || !scopeAllows(await scopesOf(adminId), target, adminId)) {
      throw new ProblemError('not_found');
    }
  };

  router.on('GET', '/spotlight', guard);
  router.on('POST', ['/spotlight/:id/skip', '/spotlight/:id/cancel'], guard, write);

  router.openapi(adminSpotlightListRoute, async (c) => {
    const { week, city_id } = c.req.valid('query');
    await inScope(c, await store.city(city_id));
    return c.json({ items: await store.list(week, city_id) } as never, 200);
  });

  const change =
    (verb: AdminTurnChange) => async (c: Context<AppEnv>, id: string, reason: string) => {
      await inScope(c, await store.turn(id));
      const result = await store.change(
        auditContextFrom(c, { permissionKey: SPOTLIGHT_PERMISSION, reason }),
        id,
        verb,
      );
      if (!result.ok) throw new ProblemError(result.code);
      return result.turn;
    };
  const skip = change('skip');
  const cancel = change('cancel');
  router.openapi(adminSpotlightSkipRoute, async (c) =>
    c.json((await skip(c, c.req.valid('param').id, c.req.valid('json').reason)) as never, 200),
  );
  router.openapi(adminSpotlightCancelRoute, async (c) =>
    c.json((await cancel(c, c.req.valid('param').id, c.req.valid('json').reason)) as never, 200),
  );
  return router;
};
