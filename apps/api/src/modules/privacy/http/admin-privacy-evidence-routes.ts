import {
  adminPrivacyEvidenceCompleteRoute,
  adminPrivacyEvidenceListRoute,
  adminPrivacyEvidenceUploadRoute,
  adminPrivacyEvidenceViewRoute,
} from '@1minitman/contracts/routes';
import type { AdminGuards } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom } from '../../admin-access';
import type { PrivacyEvidenceService } from '../infrastructure/privacy-evidence-store';

// Privacy request evidence (P-0759; TRX-536; GAP-MOD16-58; MOD-16 rule 28; coordinator rulings of
// 21 Dec 2026). `privacy.requests` (global, fresh step-up) for all four; the writes take an
// `Idempotency-Key`; every answer is `no-store`. The view is audited each time, never replayed.

const PERMISSION = 'privacy.requests';

export interface AdminPrivacyEvidenceRoutesDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): the routes answer 503 after their guard. */
  service?: PrivacyEvidenceService;
}

export const mountAdminPrivacyEvidenceRoutes = (
  router: Router,
  deps: AdminPrivacyEvidenceRoutesDeps,
): Router => {
  const guard = deps.guards.requireAdmin(PERMISSION);
  const write = [guard, idempotent(deps.idempotency)] as const;
  router.on('POST', '/privacy/requests/:id/evidence/upload-url', ...write);
  router.on('POST', '/privacy/requests/:id/evidence/:evidenceId/complete', ...write);
  router.on('GET', '/privacy/requests/:id/evidence', guard);
  router.on('POST', '/privacy/requests/:id/evidence/:evidenceId/view', guard);

  const service = () => {
    if (!deps.service) throw new ProblemError('dependency_unavailable');
    return deps.service;
  };

  router.openapi(adminPrivacyEvidenceUploadRoute, async (c) => {
    const body = c.req.valid('json');
    const upload = await service().upload(
      auditContextFrom(c, { permissionKey: PERMISSION, reason: body.reason }),
      c.req.valid('param').id.toLowerCase(),
      { mimeType: body.mime_type, bytes: body.bytes, sha256: body.sha256 },
    );
    c.header('Cache-Control', 'no-store');
    return c.json(upload, 201);
  });

  router.openapi(adminPrivacyEvidenceCompleteRoute, async (c) => {
    const { id, evidenceId } = c.req.valid('param');
    const item = await service().complete(id.toLowerCase(), evidenceId.toLowerCase());
    c.header('Cache-Control', 'no-store');
    return c.json(item, 200);
  });

  router.openapi(adminPrivacyEvidenceListRoute, async (c) => {
    const items = await service().list(c.req.valid('param').id.toLowerCase());
    c.header('Cache-Control', 'no-store');
    return c.json({ items }, 200);
  });

  router.openapi(adminPrivacyEvidenceViewRoute, async (c) => {
    const { id, evidenceId } = c.req.valid('param');
    const { reason } = c.req.valid('json');
    const link = await service().view(
      auditContextFrom(c, { permissionKey: PERMISSION, reason }),
      id.toLowerCase(),
      evidenceId.toLowerCase(),
    );
    c.header('Cache-Control', 'no-store');
    return c.json(link, 200);
  });

  return router;
};
