import {
  adminMediaBulkDecideRoute,
  adminMediaClaimRoute,
  adminMediaDecideRoute,
  adminMediaDetailRoute,
  adminMediaReleaseRoute,
  adminMediaRejectReasonListRoute,
  adminModerationQueueRoute,
  adminPromptDecideRoute,
} from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import { currentAdmin, type AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom, type Scope } from '../../admin-access';
import type { Moderation } from '../application/moderation';
import type { ModerationActor } from '../application/ports';

// `/admin/v1` A13 (MOD-04-API-05; plan §4.1, rules 16–21, [ADM A13]; TRX-026, TRX-206). The
// guard runs `media.moderate` as a scoped permission: each handler matches the row against the
// admin's scopes itself (404 outside them, rule 21), and lists filter by scope in the query.

const PERMISSION = 'media.moderate';

export interface ModerationRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** The admin's scopes for a permission (`adminScopes`). */
  scopesOf: (adminId: string, permission: string) => Promise<Scope[]>;
  /** Absent (documents, tests of other modules): every route answers 503. */
  moderation?: Moderation;
}

export const mountModerationRoutes = (router: Router, deps: ModerationRoutesDeps): Router => {
  const read = deps.guards.requireAdmin(PERMISSION, { scoped: true });
  const write = [read, idempotent(deps.idempotency)] as const;
  router.on('GET', ['/media/queue', '/media/reject-reasons', '/media/:id'], read);
  router.on(
    'POST',
    ['/media/:id/claim', '/media/:id/release', '/media/:id/decide', '/media/bulk-decide'],
    ...write,
  );
  router.on('POST', '/prompts/:id/decide', ...write);

  const service = (): Moderation => {
    if (!deps.moderation) throw new ProblemError('dependency_unavailable');
    return deps.moderation;
  };
  const actor = async (c: Context<AppEnv>, reason?: string): Promise<ModerationActor> => {
    const admin = currentAdmin(c);
    return {
      context: auditContextFrom(c, { permissionKey: PERMISSION, reason }),
      adminId: admin.adminId,
      scopes: await deps.scopesOf(admin.adminId, PERMISSION),
    };
  };

  router.openapi(adminModerationQueueRoute, async (c) => {
    const moderation = service();
    return c.json((await moderation.queue(await actor(c), c.req.valid('query'))) as never, 200);
  });

  // Before `/media/{id}`, which would take `reject-reasons` for an id.
  router.openapi(adminMediaRejectReasonListRoute, async (c) => {
    const moderation = service();
    return c.json((await moderation.rejectReasons()) as never, 200);
  });

  router.openapi(adminMediaDetailRoute, async (c) => {
    const moderation = service();
    return c.json((await moderation.detail(await actor(c), c.req.valid('param').id)) as never, 200);
  });

  router.openapi(adminMediaClaimRoute, async (c) => {
    const moderation = service();
    return c.json((await moderation.claim(await actor(c), c.req.valid('param').id)) as never, 200);
  });

  router.openapi(adminMediaReleaseRoute, async (c) => {
    const moderation = service();
    const { reason } = c.req.valid('json');
    return c.json(
      (await moderation.release(await actor(c, reason), c.req.valid('param').id)) as never,
      200,
    );
  });

  router.openapi(adminMediaDecideRoute, async (c) => {
    const moderation = service();
    const input = c.req.valid('json');
    return c.json(
      (await moderation.decide(
        await actor(c, input.reason),
        c.req.valid('param').id,
        input,
      )) as never,
      200,
    );
  });

  router.openapi(adminMediaBulkDecideRoute, async (c) => {
    const moderation = service();
    const input = c.req.valid('json');
    return c.json((await moderation.bulkDecide(await actor(c, input.reason), input)) as never, 200);
  });

  router.openapi(adminPromptDecideRoute, async (c) => {
    const moderation = service();
    const input = c.req.valid('json');
    return c.json(
      (await moderation.decidePrompt(
        await actor(c, input.reason),
        c.req.valid('param').id,
        input,
      )) as never,
      200,
    );
  });

  return router;
};
