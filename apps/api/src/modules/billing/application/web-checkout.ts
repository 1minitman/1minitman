import { prorate, type FlutterwaveClient, type PaymentChangeKind } from '@1minitman/billing';
import { ProblemError } from '../../../platform/errors';
import type { ClientKind } from '../../../platform/auth/principals';

// Web checkout through Flutterwave (MOD-10-API-04a, P-0512; plan §4.1, rules 2, 5, 6, 8; TRX-302).
// The API writes no money row (coordinator, 14 Dec 2026): it reads, creates Flutterwave's hosted
// link with our opaque reference and the member and price in Flutterwave's `meta`, and reports
// where a payment stands. `billing.sync` applies every payment, after checking it with
// Flutterwave again.

/** What the checks need about the member and the catalogue. */
export interface WebCheckoutStore {
  facts(memberId: string): Promise<{
    email: string | null;
    verified: boolean;
    badgePaid: boolean;
    liveSubscription: boolean;
  }>;
  /** The current Flutterwave price of a product, or null. */
  price(productCode: string): Promise<{
    priceId: string;
    amountUsdCents: number;
    providerProductId: string;
  } | null>;
  /** The applied payment for the member's reference, if any. */
  applied(memberId: string, txRef: string): Promise<'succeeded' | 'failed' | null>;
  /** Hands a payment Flutterwave confirmed to `billing.sync` (once per reference). */
  handOff(txRef: string, flutterwaveId: string): Promise<void>;
  /**
   * The device the member's session was opened on, or null (P-0535; TRX-319): purchase evidence,
   * carried in Flutterwave's `meta` to the payment row.
   */
  sessionDevice(memberId: string, sessionId: string): Promise<string | null>;
  /** The member's live subscription, whoever bills it (P-0516), or null. */
  livePlan(memberId: string): Promise<LivePlan | null>;
  /**
   * Hands a cancel or a scheduled downgrade to `billing.sync` (P-0516): it stops the plan at
   * Flutterwave and records the change, so the two never disagree (coordinator, 14 Dec 2026).
   * Once per request (P-0875): keyed on the member's `Idempotency-Key`, so a retry stores nothing
   * new, while a cancel after an admin's resume is a new hand-off.
   */
  handOffChange(change: PlanChange): Promise<void>;
}

export interface LivePlan {
  id: string;
  provider: string;
  plan: 'premium' | 'gold';
  /** The price the current period was paid at. */
  priceUsdCents: number;
  /** A Flutterwave subscription id we can act on exists (0124); never the id itself (TRX-298). */
  flutterwaveActionable: boolean;
  status: string;
  periodStart: Date;
  periodEnd: Date;
  cancelAtPeriodEnd: boolean;
  scheduledPlan: 'premium' | 'gold' | null;
}

export type PlanChange =
  | {
      kind: 'cancel';
      subscriptionId: string;
      memberId: string;
      reasons: CancelReason[];
      /** The member's `Idempotency-Key` for the request (P-0875). */
      requestKey: string;
    }
  | {
      kind: 'downgrade';
      subscriptionId: string;
      memberId: string;
      plan: 'premium' | 'gold';
      requestKey: string;
    };

export type CancelReason = 'cost' | 'met' | 'few' | 'break' | 'unsafe' | 'other';

export interface WebCheckoutDeps {
  store: WebCheckoutStore;
  /** Null while `FLUTTERWAVE_SECRET_KEY` is unset: every route answers 503. */
  flutterwave: () => FlutterwaveClient | null;
  /** `BILLING_WEB_URL`: where Flutterwave sends the member back; null answers 503. */
  webUrl: string | null;
  newReference?: () => string;
  now?: () => Date;
}

/**
 * The member principal's fields the checkout reads. Rule 2: only a web-app session pays on the web;
 * the session records its client (`sessions.client_kind`, migration 0122, P-0517), and the guard puts
 * it on the principal (P-0593, closing GAP-MOD10-50).
 */
export interface Caller {
  memberId: string;
  sessionId: string;
  clientKind: ClientKind;
}

export interface CheckoutStarted {
  checkout_url: string;
  tx_ref: string;
}

export interface WebCheckout {
  checkout(caller: Caller): Promise<CheckoutStarted>;
  subscribe(caller: Caller, plan: 'premium' | 'gold'): Promise<CheckoutStarted>;
  status(
    memberId: string,
    txRef: string,
  ): Promise<{ tx_ref: string; status: 'pending' | 'succeeded' | 'failed' }>;
  /** `requestKey`: the request's `Idempotency-Key` (P-0875); absent, the call is its own request. */
  change(caller: Caller, plan: 'premium' | 'gold', requestKey?: string): Promise<PlanChanged>;
  cancel(
    caller: Caller,
    reasons: CancelReason[],
    requestKey?: string,
  ): Promise<{ cancel_at_period_end: true; ends_at: string }>;
  retryRenewal(caller: Caller): Promise<CheckoutStarted>;
}

export interface PlanChanged {
  kind: 'upgrade' | 'downgrade';
  checkout_url: string | null;
  tx_ref: string | null;
  due_usd_cents: number | null;
  credit_usd_cents: number | null;
  scheduled_plan: 'premium' | 'gold' | null;
  effective_at: string | null;
}

const RANK = { premium: 1, gold: 2 } as const;

/** A Flutterwave payment-plan id the owner has not loaded yet (GAP-MOD10-12, GAP-MOD10-49). */
const notLoaded = (id: string) => id.startsWith('TBD:');

export const createWebCheckout = (deps: WebCheckoutDeps): WebCheckout => {
  const newReference = deps.newReference ?? (() => `fw.${crypto.randomUUID()}`);
  const now = deps.now ?? (() => new Date());
  const ready = async (caller: Caller) => {
    if (caller.clientKind !== 'web') throw new ProblemError('web_only');
    const client = deps.flutterwave();
    if (!client || !deps.webUrl) throw new ProblemError('dependency_unavailable');
    const facts = await deps.store.facts(caller.memberId);
    if (!facts.email) {
      // Flutterwave's checkout needs an e-mail address (GAP-MOD10-48).
      throw new ProblemError('validation', {
        errors: [{ path: 'email', code: 'required', message: 'Add an e-mail address first' }],
      });
    }
    return { client, facts, email: facts.email, webUrl: deps.webUrl };
  };
  const link = async (
    caller: Caller,
    client: FlutterwaveClient,
    email: string,
    webUrl: string,
    price: { priceId: string; amountUsdCents: number },
    paymentPlan?: string,
    change?: { kind: PaymentChangeKind; fromSubscription: string; amountDueUsdCents: number },
  ): Promise<CheckoutStarted> => {
    const txRef = newReference();
    const deviceId = await deps.store.sessionDevice(caller.memberId, caller.sessionId);
    const url = await client.createPaymentLink({
      txRef,
      amountUsdCents: price.amountUsdCents,
      redirectUrl: `${webUrl.replace(/\/$/, '')}/billing/return`,
      customerEmail: email,
      memberId: caller.memberId,
      priceId: price.priceId,
      ...(deviceId ? { deviceId } : {}),
      ...(paymentPlan ? { paymentPlan } : {}),
      ...(change ? { change } : {}),
    });
    return { checkout_url: url, tx_ref: txRef };
  };

  /** The member's live plan, billed by us (rule 8): 404 without one, 409 for a store plan. */
  const webPlan = async (memberId: string): Promise<LivePlan> => {
    const live = await deps.store.livePlan(memberId);
    if (!live) throw new ProblemError('not_found');
    if (live.provider !== 'flutterwave') throw new ProblemError('store_billed');
    return live;
  };
  const downgraded = (live: LivePlan, plan: 'premium' | 'gold'): PlanChanged => ({
    kind: 'downgrade',
    checkout_url: null,
    tx_ref: null,
    due_usd_cents: null,
    credit_usd_cents: null,
    scheduled_plan: plan,
    effective_at: live.periodEnd.toISOString(),
  });

  return {
    async checkout(caller) {
      const { client, facts, email, webUrl } = await ready(caller);
      if (facts.badgePaid) throw new ProblemError('already_paid');
      const price = await deps.store.price('black_badge');
      if (!price) throw new ProblemError('dependency_unavailable');
      return link(caller, client, email, webUrl, price);
    },

    async subscribe(caller, plan) {
      const { client, facts, email, webUrl } = await ready(caller);
      if (!facts.verified) throw new ProblemError('verification_required');
      if (facts.liveSubscription) throw new ProblemError('subscription_exists');
      const price = await deps.store.price(`${plan}_monthly`);
      if (!price || notLoaded(price.providerProductId)) {
        throw new ProblemError('dependency_unavailable');
      }
      return link(caller, client, email, webUrl, price, price.providerProductId);
    },

    async change(caller, plan, requestKey = crypto.randomUUID()) {
      const { client, email, webUrl } = await ready(caller);
      const live = await webPlan(caller.memberId);
      if (live.status === 'grace') throw new ProblemError('payment_declined');
      if (live.cancelAtPeriodEnd) {
        // Asking again for the downgrade already scheduled answers it again.
        if (live.scheduledPlan === plan) return downgraded(live, plan);
        throw new ProblemError('subscription_ending');
      }
      if (plan === live.plan) {
        throw new ProblemError('validation', {
          errors: [{ path: 'plan', code: 'not_allowed', message: 'That is the current plan' }],
        });
      }
      if (RANK[plan] < RANK[live.plan]) {
        // Rule 7: at the period end. Flutterwave cannot move a subscription to a cheaper plan, so
        // the current one stops renewing and the lower plan is offered then (GAP-MOD10-55).
        if (!live.flutterwaveActionable) {
          throw new ProblemError('dependency_unavailable');
        }
        await deps.store.handOffChange({
          kind: 'downgrade',
          subscriptionId: live.id,
          memberId: caller.memberId,
          plan,
          requestKey,
        });
        return downgraded(live, plan);
      }
      // Rule 7: now, prorated (TRX-079). The first payment of the new plan's subscription is the
      // amount due; once it is verified, billing.sync switches the plan and stops the old one.
      const price = await deps.store.price(`${plan}_monthly`);
      if (!price || notLoaded(price.providerProductId)) {
        throw new ProblemError('dependency_unavailable');
      }
      const { creditUsdCents, dueUsdCents } = prorate({
        currentPriceUsdCents: live.priceUsdCents,
        newPriceUsdCents: price.amountUsdCents,
        periodStart: live.periodStart,
        periodEnd: live.periodEnd,
        at: now(),
      });
      // Flutterwave cannot take a payment of nothing; prices are admin-managed (A21), so a new
      // price at or below the unused credit is refused rather than started free.
      if (dueUsdCents <= 0) {
        throw new ProblemError('validation', {
          errors: [
            { path: 'plan', code: 'not_allowed', message: 'Nothing is due for this change' },
          ],
        });
      }
      const started = await link(
        caller,
        client,
        email,
        webUrl,
        { priceId: price.priceId, amountUsdCents: dueUsdCents },
        price.providerProductId,
        { kind: 'upgrade', fromSubscription: live.id, amountDueUsdCents: dueUsdCents },
      );
      return {
        kind: 'upgrade',
        ...started,
        due_usd_cents: dueUsdCents,
        credit_usd_cents: creditUsdCents,
        scheduled_plan: null,
        effective_at: null,
      };
    },

    async cancel(caller, reasons, requestKey = crypto.randomUUID()) {
      if (caller.clientKind !== 'web') throw new ProblemError('web_only');
      if (!deps.flutterwave()) throw new ProblemError('dependency_unavailable');
      const live = await webPlan(caller.memberId);
      // In grace Flutterwave has stopped the subscription itself after its retries; billing.sync
      // records the cancel without asking it again.
      if (live.status !== 'grace' && !live.cancelAtPeriodEnd && !live.flutterwaveActionable) {
        throw new ProblemError('dependency_unavailable');
      }
      const answer = { cancel_at_period_end: true, ends_at: live.periodEnd.toISOString() } as const;
      // Cancelled already (no downgrade waiting to become a cancel): the same answer, no new
      // hand-off, now that each request is its own (P-0875).
      if (live.cancelAtPeriodEnd && !live.scheduledPlan) return answer;
      await deps.store.handOffChange({
        kind: 'cancel',
        subscriptionId: live.id,
        memberId: caller.memberId,
        reasons: [...new Set(reasons)],
        requestKey,
      });
      return answer;
    },

    async retryRenewal(caller) {
      const { client, email, webUrl } = await ready(caller);
      const live = await webPlan(caller.memberId);
      // Rule 9 and the ruling on GAP-MOD10-51: a card is taken only to retry a failed renewal.
      if (live.status !== 'grace') throw new ProblemError('not_in_grace');
      const price = await deps.store.price(`${live.plan}_monthly`);
      if (!price || notLoaded(price.providerProductId)) {
        throw new ProblemError('dependency_unavailable');
      }
      return link(caller, client, email, webUrl, price, price.providerProductId, {
        kind: 'renewal',
        fromSubscription: live.id,
        amountDueUsdCents: price.amountUsdCents,
      });
    },

    async status(memberId, txRef) {
      const client = deps.flutterwave();
      if (!client) throw new ProblemError('dependency_unavailable');
      const applied = await deps.store.applied(memberId, txRef);
      // A failed attempt can be followed by a paid retry on the same reference, so only a
      // succeeded row ends the question; otherwise Flutterwave is asked.
      if (applied === 'succeeded') return { tx_ref: txRef, status: applied };
      const verified = await client.verifyByReference(txRef);
      // Another member's reference, or none: the same 404.
      if (!verified || verified.memberId !== memberId) throw new ProblemError('not_found');
      if (verified.status === 'successful') {
        await deps.store.handOff(txRef, verified.id);
        return { tx_ref: txRef, status: 'pending' };
      }
      return { tx_ref: txRef, status: verified.status === 'failed' ? 'failed' : 'pending' };
    },
  };
};
