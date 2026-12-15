import type { FlutterwaveClient } from '@1minitman/billing';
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
}

export interface WebCheckoutDeps {
  store: WebCheckoutStore;
  /** Null while `FLUTTERWAVE_SECRET_KEY` is unset: every route answers 503. */
  flutterwave: () => FlutterwaveClient | null;
  /** `BILLING_WEB_URL`: where Flutterwave sends the member back; null answers 503. */
  webUrl: string | null;
  newReference?: () => string;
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
}

/** A Flutterwave payment-plan id the owner has not loaded yet (GAP-MOD10-12, GAP-MOD10-49). */
const notLoaded = (id: string) => id.startsWith('TBD:');

export const createWebCheckout = (deps: WebCheckoutDeps): WebCheckout => {
  const newReference = deps.newReference ?? (() => `fw.${crypto.randomUUID()}`);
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
  ): Promise<CheckoutStarted> => {
    const txRef = newReference();
    const url = await client.createPaymentLink({
      txRef,
      amountUsdCents: price.amountUsdCents,
      redirectUrl: `${webUrl.replace(/\/$/, '')}/billing/return`,
      customerEmail: email,
      memberId: caller.memberId,
      priceId: price.priceId,
      ...(paymentPlan ? { paymentPlan } : {}),
    });
    return { checkout_url: url, tx_ref: txRef };
  };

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
