import type { Router } from '../http/router';
import { problemResponse } from '../http/problem';
import { rateLimit, type RateLimits } from '../rate-limit';
import { WebhookStoreUnavailableError, type WebhookIntake } from './intake';

/**
 * P-1038 (TRX-814, L1; migration 0304): every `POST /webhooks/*` counts per caller address, 600 a
 * minute by default, admin-managed in `rate_limit_policies`. Counted before the vendor is looked
 * up, so an unknown path, an unconfigured vendor and a forged signature all count.
 */
export const WEBHOOKS_INBOUND_POLICY = 'webhooks.inbound';

/**
 * `POST /webhooks/<path>` for every registered vendor [TR §8.2], [1MM-STD-13 §4.7]. Not an
 * OpenAPI operation: vendors are the callers and webhooks are in no client SDK (1MM-ADR-0004).
 * A processing failure is never answered with a 4xx, since a 4xx tells most vendors to stop
 * retrying; only a missing or invalid signature (401) or an unreadable body (400) is.
 * `rateLimits` absent: nothing is counted (unit tests of the pipeline only; the app passes it).
 */
export const mountWebhookRoutes = (
  router: Router,
  intake: WebhookIntake,
  rateLimits?: RateLimits,
): Router => {
  if (rateLimits) router.post('/:vendor', rateLimit(rateLimits, WEBHOOKS_INBOUND_POLICY));
  router.post('/:vendor', async (c) => {
    const vendor = intake.vendorFor(c.req.param('vendor'));
    if (!vendor) return problemResponse(c, 'not_found');
    // A vendor that cannot verify anything yet (its secret unset) refuses before the body is read
    // and stores nothing (MOD-10-API-03, GAP-MOD10-25). Every vendor route is registered whether
    // or not its secret is set, so each unconfigured one answers this same 503 and the vendor
    // keeps retrying until it is (P-1038, L9).
    if (vendor.available && !vendor.available()) {
      return problemResponse(c, 'dependency_unavailable');
    }

    let rawBody: Uint8Array;
    try {
      rawBody = new Uint8Array(await c.req.arrayBuffer());
    } catch {
      return problemResponse(c, 'bad_request', { detail: 'The request body could not be read' });
    }

    try {
      const outcome = await intake.receive(vendor, { rawBody, headers: c.req.raw.headers });
      switch (outcome.kind) {
        case 'invalid_signature':
          return problemResponse(c, 'webhook_signature_invalid');
        case 'unreadable':
          return problemResponse(c, 'bad_request', { detail: 'The body is not a valid event' });
        default:
          // accepted, ignored and duplicate: the same 200 every time.
          return c.json({ received: true }, 200);
      }
    } catch (error) {
      if (error instanceof WebhookStoreUnavailableError) {
        return problemResponse(c, 'dependency_unavailable');
      }
      throw error;
    }
  });
  return router;
};
