import { adminConsentReceiptsRoute, consentReceiptCreateRoute } from '@1minitman/contracts/routes';
import type { AdminGuards } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { publicTokenPipeline, type PublicFormDeps } from '../../public-forms';
import type {
  AdminConsentReceiptReads,
  ConsentReceiptStore,
} from '../infrastructure/consent-receipt-store';

// Consent receipts (MOD-16-API-06, P-0706; TRX-484; rule 24; coordinator rulings of 21 Dec 2026).
// The public route runs the form pipeline's light half (Origin, JSON, Idempotency-Key,
// `public.forms`, maintenance), as waitlist/confirm does (Q1); the form key is in
// `exempt_forms` (0219), so a consent choice is recorded during website maintenance too (Q6).
// The platform's request log line names the method, path, status and time only, never an
// address or an agent, so nothing is excluded here.

/** The form key in the pipeline and in `site_settings.maintenance.exempt_forms` (0219). */
export const CONSENT_RECEIPTS_FORM = 'consent_receipts';

export interface ConsentReceiptRoutesDeps {
  forms: PublicFormDeps;
  /** Absent (documents, tests of other surfaces): 503. */
  store?: ConsentReceiptStore;
}

export const mountConsentReceiptRoutes = (router: Router, deps: ConsentReceiptRoutesDeps) => {
  router.use('/consent-receipts', ...publicTokenPipeline(deps.forms, CONSENT_RECEIPTS_FORM));
  router.openapi(consentReceiptCreateRoute, async (c) => {
    if (!deps.store) throw new ProblemError('dependency_unavailable');
    const body = c.req.valid('json');
    // Q2: Global Privacy Control from the body or the browser's own header.
    const gpc = body.gpc || c.req.header('sec-gpc')?.trim() === '1';
    const outcome = await deps.store.record({
      receiptId: body.receipt_id.toLowerCase(),
      choices: body.choices,
      policyVersion: body.policy_version,
      gpc,
      locale: body.locale,
    });
    if (outcome === 'unknown_version') {
      throw new ProblemError('validation', {
        errors: [
          {
            path: 'policy_version',
            code: 'not_allowed',
            message: 'Not a version of the published cookie policy',
          },
        ],
      });
    }
    return c.body(null, 204);
  });
  return router;
};

export interface AdminConsentReceiptRoutesDeps {
  guards: AdminGuards;
  reads?: AdminConsentReceiptReads;
}

/** `GET /admin/v1/consent-receipts` (`privacy.requests`, global, fresh step-up as A36). */
export const mountAdminConsentReceiptRoutes = (
  router: Router,
  deps: AdminConsentReceiptRoutesDeps,
) => {
  router.on('GET', '/consent-receipts', deps.guards.requireAdmin('privacy.requests'));
  router.openapi(adminConsentReceiptsRoute, async (c) => {
    if (!deps.reads) throw new ProblemError('dependency_unavailable');
    const q = c.req.valid('query');
    return c.json(
      (await deps.reads.list({
        limit: q.limit,
        ...(q.cursor ? { cursor: q.cursor } : {}),
        // P-1494 (TRX-1269): the public route stores the id in lower case.
        ...(q.receipt_id !== undefined ? { receiptId: q.receipt_id.toLowerCase() } : {}),
        ...(q.policy_version !== undefined ? { policyVersion: q.policy_version } : {}),
        ...(q.gpc !== undefined ? { gpc: q.gpc } : {}),
        ...(q.locale !== undefined ? { locale: q.locale } : {}),
        ...(q.from !== undefined ? { from: q.from } : {}),
        ...(q.to !== undefined ? { to: q.to } : {}),
      })) as never,
      200,
    );
  });
  return router;
};
