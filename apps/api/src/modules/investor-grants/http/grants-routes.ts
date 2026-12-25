import {
  adminInvestorGrantCreateRoute,
  adminInvestorGrantListRoute,
  adminInvestorGrantRevokeRoute,
  publicInvestorDocumentOpenRoute,
} from '@1minitman/contracts/routes';
import type { AdminGuards } from '../../../platform/auth/admin';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { auditContextFrom } from '../../admin-access';
import { publicTokenPipeline, type PublicFormDeps } from '../../public-forms';
import type { GrantsStore, OpenStore } from '../infrastructure/grants-store';

// Investor document grants (MOD-15-API-06 grants, P-0871; TRX-646; MOD-15 rule 17; [WEB §5.5]
// item 4). The admin's three routes under `investors.grant_access` (each write with a reason and an
// `Idempotency-Key`, audited); the recipient's open on the token pipeline (`public.forms`).

const GRANT = 'investors.grant_access';

export interface GrantsAdminDeps {
  guards: AdminGuards;
  idempotency: IdempotencyStore;
  /** Absent (documents, tests of other modules): every route refuses with 503. */
  store?: GrantsStore;
}

export const mountInvestorGrantsAdminRoutes = (router: Router, deps: GrantsAdminDeps) => {
  const { guards } = deps;
  const write = idempotent(deps.idempotency);
  const need = () => {
    if (!deps.store) throw new ProblemError('dependency_unavailable');
    return deps.store;
  };

  router.on('GET', '/cms/investors/:id/grants', guards.requireAdmin(GRANT));
  router.openapi(adminInvestorGrantListRoute, async (c) => {
    const items = await need().list(c.req.valid('param').id);
    if (!items) throw new ProblemError('not_found');
    return c.json({ items } as never, 200);
  });

  router.on('POST', '/cms/investors/:id/grants', guards.requireAdmin(GRANT), write);
  router.openapi(adminInvestorGrantCreateRoute, async (c) => {
    const { reason, recipient_email, contact_submission_id } = c.req.valid('json');
    const context = auditContextFrom(c, { permissionKey: GRANT, reason });
    const grant = await need().create(context, c.req.valid('param').id, {
      recipientEmail: recipient_email,
      ...(contact_submission_id ? { contactSubmissionId: contact_submission_id } : {}),
    });
    return c.json(grant as never, 201);
  });

  router.on('POST', '/cms/investors/:id/grants/:grantId/revoke', guards.requireAdmin(GRANT), write);
  router.openapi(adminInvestorGrantRevokeRoute, async (c) => {
    const { reason } = c.req.valid('json');
    const { id, grantId } = c.req.valid('param');
    const context = auditContextFrom(c, { permissionKey: GRANT, reason });
    return c.json((await need().revoke(context, id, grantId, reason)) as never, 200);
  });
  return router;
};

/** The form key of the open in the pipeline and in `exempt_forms` (not exempt). */
export const OPEN_FORM = 'investor_document_open';

export interface OpenRouteDeps {
  forms: PublicFormDeps;
  /** Absent when the store is not wired: the route answers 503 after the pipeline. */
  store?: OpenStore;
}

export const mountInvestorDocumentOpenRoute = (router: Router, deps: OpenRouteDeps) => {
  router.use('/investor-documents/open', ...publicTokenPipeline(deps.forms, OPEN_FORM));
  router.openapi(publicInvestorDocumentOpenRoute, async (c) => {
    if (!deps.store) throw new ProblemError('dependency_unavailable');
    const download = await deps.store.open(c.req.valid('json').token);
    c.header('Cache-Control', 'no-store');
    return c.json({ url: download.url, expires_at: download.expiresAt.toISOString() }, 200);
  });
  return router;
};
