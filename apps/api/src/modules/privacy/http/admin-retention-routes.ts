import {
  adminPrivacyBiometricsRoute,
  adminPrivacyRetentionRoute,
} from '@1minitman/contracts/routes';
import type { AdminGuards } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import type { AdminRetentionReads } from '../infrastructure/admin-retention-store';

// A36 Retention and Biometrics (MOD-16-API-05c, P-0704; TRX-482; plan §4.1, rule 25). Reads under
// `privacy.requests` (global, step-up per its seed); not audited.

const PERMISSION = 'privacy.requests';

export interface AdminRetentionRoutesDeps {
  guards: AdminGuards;
  /** Absent (documents, tests of other modules): the routes answer 503 after their guard. */
  reads?: AdminRetentionReads;
}

export const mountAdminRetentionRoutes = (
  router: Router,
  deps: AdminRetentionRoutesDeps,
): Router => {
  router.on('GET', '/privacy/retention', deps.guards.requireAdmin(PERMISSION));
  router.on('GET', '/privacy/biometrics', deps.guards.requireAdmin(PERMISSION));

  router.openapi(adminPrivacyRetentionRoute, async (c) => {
    if (!deps.reads) throw new ProblemError('dependency_unavailable');
    return c.json(await deps.reads.retention(), 200);
  });

  router.openapi(adminPrivacyBiometricsRoute, async (c) => {
    if (!deps.reads) throw new ProblemError('dependency_unavailable');
    return c.json(await deps.reads.biometrics(), 200);
  });

  return router;
};
