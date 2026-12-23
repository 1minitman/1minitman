import { adminPayoutsImportRoute, adminPayoutsRoute } from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import type { AdminGuards } from '../../../platform/auth/admin';
import { auditContextFrom } from '../../admin-access';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import type { Payouts } from '../infrastructure/payouts';

// `/admin/v1/billing/payouts` (P-0876; TRX-651; TRX-077; [ADM A23]): the list under
// `billing.read` and the CSV import under `billing.payouts.import` (with its reason and an
// idempotency key). Answers are `no-store`.

export interface PayoutsRoutesDeps {
  guards: AdminGuards;
  /** Absent (documents, tests of other modules): both routes answer 503 after their guard. */
  payouts?: Payouts;
  idempotency?: IdempotencyStore;
}

export const mountPayoutsRoutes = (router: Router, deps: PayoutsRoutesDeps): Router => {
  router.on('GET', '/billing/payouts', deps.guards.requireAdmin('billing.read'));
  router.on(
    'POST',
    '/billing/payouts/import',
    deps.guards.requireAdmin('billing.payouts.import'),
    ...(deps.idempotency ? [idempotent(deps.idempotency)] : []),
  );
  const payouts = (): Payouts => {
    if (!deps.payouts) throw new ProblemError('dependency_unavailable');
    return deps.payouts;
  };
  const send = <T>(c: Context<AppEnv>, body: T) => {
    c.header('Cache-Control', 'no-store');
    return c.json(body as never, 200);
  };
  router.openapi(adminPayoutsRoute, async (c) =>
    send(c, await payouts().list(c.req.valid('query'))),
  );
  router.openapi(adminPayoutsImportRoute, async (c) => {
    const body = c.req.valid('json');
    if (!deps.idempotency) throw new ProblemError('dependency_unavailable');
    const context = auditContextFrom(c, {
      permissionKey: 'billing.payouts.import',
      reason: body.reason,
    });
    return send(
      c,
      await payouts().importCsv(context, {
        provider: body.provider,
        fileName: body.file_name,
        csv: body.csv,
      }),
    );
  });
  return router;
};
