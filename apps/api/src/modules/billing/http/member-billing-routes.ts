import {
  BILLING_READ_STATUSES,
  memberBillingHistoryRoute,
  memberBillingRestoreRoute,
  memberBillingRoute,
  memberInvoicePdfRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { rateLimit, type RateLimits } from '../../../platform/rate-limit';
import type { Bucket, ObjectStorage } from '../../../platform/storage';
import type { MemberBillingStore } from '../infrastructure/member-billing-store';

// `/v1` BL1 and BL2 (MOD-10-API-05a, P-0510; plan §4.1; TRX-298). Read-only; every route needs
// the member token, and every row is the member's own (row-level security, migration 0118).

/** The rate-limit policy of the three read routes. */
export const BILLING_READS_POLICY = 'billing.reads';
/** Restore: 5 an hour per member (owner-approved; GAP-MOD10-37). */
export const BILLING_RESTORE_POLICY = 'billing.restore';

export interface MemberBillingRoutesDeps {
  guards: MemberGuards;
  /** `billing.reads`: 60 a minute per member (owner, 14 Dec 2026); no row, no limit. */
  rateLimits: RateLimits;
  /** Absent (documents, tests of other modules): the routes answer 503. */
  billing?: MemberBillingStore;
  /** Absent (storage not set): the PDF route answers 503. */
  /** `linkSeconds` reads `storage.download_url_seconds` (P-0993); the port's 300 s without it. */
  invoices?: { storage: ObjectStorage; bucket: Bucket; linkSeconds?: () => Promise<number> };
}

export const mountMemberBillingRoutes = (router: Router, deps: MemberBillingRoutesDeps): Router => {
  const need = <T>(dep: T | undefined): T => {
    if (!dep) throw new ProblemError('dependency_unavailable');
    return dep;
  };
  const member = deps.guards.requireMember();
  // P-1245 (TRX-1019): billing stays readable while restricted or suspended (plan §6).
  const reader = deps.guards.requireMember({ allow: BILLING_READ_STATUSES });
  const limited = rateLimit(deps.rateLimits, BILLING_READS_POLICY);
  for (const path of ['/me/billing', '/me/billing/history', '/me/invoices/:id/pdf']) {
    router.on('GET', path, reader);
    router.on('GET', path, limited);
  }
  router.on('POST', '/billing/restore', member);
  router.on('POST', '/billing/restore', rateLimit(deps.rateLimits, BILLING_RESTORE_POLICY));

  router.openapi(memberBillingRestoreRoute, async (c) => {
    const outcome = await need(deps.billing).requestRestore(currentMember(c).memberId);
    c.header('Cache-Control', 'no-store');
    const restore = outcome.recorded ? ('requested' as const) : ('already_requested' as const);
    return c.json({ restore, billing: outcome.billing }, 202);
  });

  router.openapi(memberBillingRoute, async (c) => {
    const billing = await need(deps.billing).billing(currentMember(c).memberId);
    c.header('Cache-Control', 'no-store');
    return c.json(billing, 200);
  });

  router.openapi(memberBillingHistoryRoute, async (c) => {
    const page = await need(deps.billing).history(currentMember(c).memberId, c.req.valid('query'));
    c.header('Cache-Control', 'no-store');
    return c.json(page, 200);
  });

  router.openapi(memberInvoicePdfRoute, async (c) => {
    const { id } = c.req.valid('param');
    const found = await need(deps.billing).invoiceKey(currentMember(c).memberId, id);
    if (found === 'not_found') throw new ProblemError('not_found');
    if (found.key === null) throw new ProblemError('not_rendered');
    const { storage, bucket, linkSeconds } = need(deps.invoices);
    const link = storage.presignDownload(
      { bucket, key: found.key },
      {
        responseContentType: 'application/pdf',
        ...(linkSeconds ? { expiresInSeconds: await linkSeconds() } : {}),
      },
    );
    c.header('Cache-Control', 'no-store');
    return c.json({ url: link.url, expires_at: link.expiresAt.toISOString() }, 200);
  });

  return router;
};
