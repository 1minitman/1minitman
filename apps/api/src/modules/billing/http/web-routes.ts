import { FlutterwaveQueryError, FlutterwaveUnavailableError } from '@1minitman/billing';
import {
  BILLING_READ_STATUSES,
  flutterwaveCheckoutRoute,
  flutterwavePaymentMethodRoute,
  flutterwavePaymentStatusRoute,
  flutterwaveSubscriptionCancelRoute,
  flutterwaveSubscriptionChangeRoute,
  flutterwaveSubscriptionResumeRoute,
  flutterwaveSubscriptionRoute,
  prorationPreviewRoute,
} from '@1minitman/contracts/routes';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { idempotent, type IdempotencyStore } from '../../../platform/idempotency';
import { rateLimit, type RateLimits } from '../../../platform/rate-limit';
import type { WebCheckout } from '../application/web-checkout';

// `/v1/billing/flutterwave/*` (MOD-10-API-04a, P-0512; plan §4.1; TRX-302). Members only;
// `billing.checkout` (10 an hour) on the two that start a payment, `billing.reads` on the status;
// `Idempotency-Key` on both starts (rule 20).

export interface WebBillingRoutesDeps {
  guards: MemberGuards;
  rateLimits: RateLimits;
  idempotency: IdempotencyStore;
  /** Absent: every route answers 503. */
  checkout?: WebCheckout;
}

/** A vendor failure answers 503 (not configured) or 502 (Flutterwave failed or was too slow). */
const vendor = async <T>(run: () => Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    if (error instanceof FlutterwaveUnavailableError)
      throw new ProblemError('dependency_unavailable');
    if (error instanceof FlutterwaveQueryError) throw new ProblemError('provider_error');
    throw error;
  }
};

export const mountWebBillingRoutes = (router: Router, deps: WebBillingRoutesDeps): Router => {
  const member = deps.guards.requireMember();
  const need = () => {
    if (!deps.checkout) throw new ProblemError('dependency_unavailable');
    return deps.checkout;
  };
  const checkoutLimit = rateLimit(deps.rateLimits, 'billing.checkout');
  const replay = idempotent(deps.idempotency);
  router.on('POST', '/billing/flutterwave/checkout', member, checkoutLimit, replay);
  router.on('POST', '/billing/flutterwave/subscription', member, checkoutLimit, replay);
  for (const path of ['change', 'resume', 'payment-method']) {
    router.on('POST', `/billing/flutterwave/subscription/${path}`, member, checkoutLimit, replay);
  }
  // P-1245 (TRX-1019): a member can cancel what they pay for while restricted or suspended.
  router.on(
    'POST',
    '/billing/flutterwave/subscription/cancel',
    deps.guards.requireMember({ allow: BILLING_READ_STATUSES }),
    checkoutLimit,
    replay,
  );
  router.on(
    'GET',
    '/billing/flutterwave/verify',
    member,
    rateLimit(deps.rateLimits, 'billing.reads'),
  );
  router.on(
    'GET',
    '/billing/proration-preview',
    member,
    rateLimit(deps.rateLimits, 'billing.reads'),
  );

  router.openapi(flutterwaveCheckoutRoute, async (c) => {
    const caller = currentMember(c);
    return c.json(await vendor(() => need().checkout(caller)), 200);
  });
  router.openapi(flutterwaveSubscriptionRoute, async (c) => {
    const caller = currentMember(c);
    const { plan } = c.req.valid('json');
    return c.json(await vendor(() => need().subscribe(caller, plan)), 200);
  });
  router.openapi(flutterwavePaymentStatusRoute, async (c) => {
    const { memberId } = currentMember(c);
    const { tx_ref } = c.req.valid('query');
    return c.json(await vendor(() => need().status(memberId, tx_ref)), 200);
  });
  router.openapi(flutterwaveSubscriptionChangeRoute, async (c) => {
    const caller = currentMember(c);
    const { plan } = c.req.valid('json');
    // The member's Idempotency-Key keys the hand-off (P-0875): a retry stores nothing new.
    const key = c.req.header('idempotency-key');
    return c.json(await vendor(() => need().change(caller, plan, key)), 200);
  });
  router.openapi(prorationPreviewRoute, async (c) => {
    // P-0885: GD5's preview of the change; nothing is started and Flutterwave is not asked.
    const caller = currentMember(c);
    const { plan } = c.req.valid('query');
    return c.json(await need().preview(caller, plan), 200);
  });
  router.openapi(flutterwaveSubscriptionCancelRoute, async (c) => {
    const caller = currentMember(c);
    const { reasons } = c.req.valid('json');
    const key = c.req.header('idempotency-key');
    return c.json(await vendor(() => need().cancel(caller, reasons, key)), 202);
  });
  router.openapi(flutterwaveSubscriptionResumeRoute, async (c) => {
    const caller = currentMember(c);
    const key = c.req.header('idempotency-key');
    return c.json(await vendor(() => need().resume(caller, key)), 202);
  });
  router.openapi(flutterwavePaymentMethodRoute, async (c) => {
    const caller = currentMember(c);
    return c.json(await vendor(() => need().retryRenewal(caller)), 200);
  });
  return router;
};
