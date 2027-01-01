import { timeoutFor, type TimeoutOption } from '../timeout';

// Flutterwave, the web payment vendor (MOD-10-API-04a, P-0512; plan §4.1, rules 2, 5, 6, 19, 20;
// TRX-302). Members pay only on Flutterwave's hosted checkout (GAP-MOD10-06, closed): we create a
// payment link and redirect, and our API never receives a card number. A payment is believed only
// after `verify_by_reference` says it succeeded for our amount, currency and member. REST v3.

const BASE = 'https://api.flutterwave.com/v3';

/**
 * Every call has a timeout (1MM-STD-16 §6): this one when no `timeoutMs` is given;
 * `vendors.flutterwave.timeout_ms` is seeded at the same value (P-1005, TRX-781; migration 0293).
 */
export const FLUTTERWAVE_TIMEOUT_MS = 10_000;

/** Which Flutterwave environment a secret key belongs to: test keys carry `_TEST`. */
export type FlutterwaveEnvironment = 'sandbox' | 'production';
export const environmentOfKey = (secretKey: string): FlutterwaveEnvironment =>
  secretKey.includes('_TEST') ? 'sandbox' : 'production';

export interface PaymentLinkInput {
  /** Our reference, also the pending transaction's idempotency key. */
  txRef: string;
  amountUsdCents: number;
  /** Where Flutterwave sends the member back (the web app's verify page). */
  redirectUrl: string;
  customerEmail: string;
  /** A Flutterwave payment plan id, for a subscription. */
  paymentPlan?: string;
  /**
   * Who and what the payment is for, stored by Flutterwave and returned by verification. Set here,
   * server-side with the secret key, so a member cannot change it; `tx_ref` itself stays opaque.
   */
  memberId: string;
  priceId: string;
  /**
   * The device of the member's session at checkout (P-0535; TRX-319), kept as purchase evidence
   * (`transactions.device_id`); our own random id, absent when the session holds none.
   */
  deviceId?: string;
  /**
   * A change to a live web subscription (MOD-10-API-04b, P-0516): an upgrade, whose first payment
   * is the prorated amount due, or a renewal retried in grace. The subscription it changes and the
   * amount we asked for travel in `meta`, so the worker checks the payment against them.
   */
  change?: { kind: PaymentChangeKind; fromSubscription: string; amountDueUsdCents: number };
}

/** What a payment changes on a live web subscription (P-0516); absent for a new purchase. */
export type PaymentChangeKind = 'upgrade' | 'renewal';

/** What `verify_by_reference` says about a payment; card fields only as Flutterwave masks them. */
export interface VerifiedPayment {
  id: string;
  /** Our reference, or Flutterwave's own on a recurring charge; '' when it has none (P-1292). */
  txRef: string;
  status: string;
  amountUsdCents: number;
  currency: string;
  customerEmail: string | null;
  paymentType: string | null;
  card: { token: string; last4: string; brand: string | null; expiry: string | null } | null;
  /** Our `meta`, as Flutterwave stored it at checkout. */
  memberId: string | null;
  priceId: string | null;
  /** The e-mail address the checkout was made out to (absent on links made before P-0512's fix). */
  metaEmail?: string | null;
  /** The checkout session's device, from our `meta` (P-0535); absent on older links. */
  deviceId?: string | null;
  /** Set for an upgrade or a renewal retry (P-0516), from our `meta`. */
  change?: { kind: PaymentChangeKind; fromSubscription: string; amountDueUsdCents: number } | null;
  createdAt: string | null;
}

export interface FlutterwaveClient {
  readonly environment: FlutterwaveEnvironment;
  /** The hosted checkout URL for a new payment. */
  createPaymentLink(input: PaymentLinkInput): Promise<string>;
  /** The payment for our reference, or null when Flutterwave has none. */
  verifyByReference(txRef: string): Promise<VerifiedPayment | null>;
  /** The subscription a payment-plan payment started, or null. */
  subscriptionOf(transactionId: string): Promise<string | null>;
  /**
   * P-1292 (TRX-1066): one charge by Flutterwave's transaction id (`GET /transactions/{id}/verify`),
   * or null when Flutterwave has none. A recurring charge may carry no reference of ours.
   */
  verifyById(transactionId: string): Promise<VerifiedPayment | null>;
  /** P-1292: the ids of the customer's subscriptions in one status (`GET /subscriptions?email=`). */
  subscriptionIdsOf(customerEmail: string, status: 'active' | 'cancelled'): Promise<string[]>;
  /**
   * P-1292: the ids of the customer's charges between two days (YYYY-MM-DD; `GET /transactions`),
   * for `billing.renewal_watch`'s backstop.
   */
  chargeIdsOf(customerEmail: string, from: string, to: string): Promise<string[]>;
  /**
   * Stops a subscription renewing (`PUT /subscriptions/{id}/cancel`; P-0516). When Flutterwave
   * refuses, the customer's cancelled subscriptions are listed (`GET /subscriptions?email=&status=
   * cancelled`): one already cancelled counts as done, so a retried cancel always completes.
   */
  cancelSubscription(
    subscriptionId: string,
    customerEmail?: string | null,
    /**
     * P-1407 (TRX-1182): the caller's state the cancel was decided on. Not sent; `billing.sync`
     * keys its memo on it, so a cancel decided on a state that has since changed is not reused.
     */
    decidedOn?: string,
  ): Promise<void>;
}

/** No secret key: nothing is created or believed (503). */
export class FlutterwaveUnavailableError extends Error {
  override readonly name = 'FlutterwaveUnavailableError';
}

/** Flutterwave answered with an error, an unreadable body, or not in time. */
export class FlutterwaveQueryError extends Error {
  override readonly name = 'FlutterwaveQueryError';
  constructor(readonly status: number) {
    super(`Flutterwave answered ${status}`);
  }
}

type Raw = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

/** Our change marker from `meta`, or null when it is absent or not ours. */
const changeOf = (meta: Raw | null): VerifiedPayment['change'] => {
  const kind = meta?.change;
  const from = str(meta?.from_subscription);
  const due = Number(meta?.amount_due);
  if ((kind !== 'upgrade' && kind !== 'renewal') || !from) return null;
  if (!Number.isSafeInteger(due) || due <= 0) return null;
  return { kind, fromSubscription: from, amountDueUsdCents: due };
};

/** Major units to cents, without float drift (2.5 → 250). */
export const toCents = (amount: unknown): number | null =>
  typeof amount === 'number' && Number.isFinite(amount) ? Math.round(amount * 100) : null;

/** Reads `verify_by_reference`'s `data` into the record above; null when it is not a payment. */
export const parseVerified = (body: unknown): VerifiedPayment | null => {
  const data = (body as { data?: Raw } | null)?.data;
  if (!data || typeof data !== 'object') return null;
  const id = data.id;
  // P-1292: a recurring charge may have no reference; '' never matches one of ours.
  const txRef = str(data.tx_ref) ?? '';
  const status = str(data.status);
  const cents = toCents(data.amount);
  const currency = str(data.currency);
  if (
    (typeof id !== 'number' && typeof id !== 'string') ||
    !status ||
    cents === null ||
    !currency
  ) {
    return null;
  }
  const card = (data.card ?? null) as Raw | null;
  const token = card ? str(card.token) : null;
  const last4 = card ? str(card.last_4digits) : null;
  const meta = (data.meta ?? null) as Raw | null;
  return {
    id: String(id),
    txRef,
    status,
    amountUsdCents: cents,
    currency,
    customerEmail: str((data.customer as Raw | undefined)?.email),
    paymentType: str(data.payment_type),
    card:
      token && last4 && /^[0-9]{4}$/.test(last4)
        ? { token, last4, brand: str(card!.type), expiry: str(card!.expiry) }
        : null,
    memberId: str(meta?.member_id),
    priceId: str(meta?.price_id),
    metaEmail: str(meta?.customer_email),
    deviceId: str(meta?.device_id),
    change: changeOf(meta),
    createdAt: str(data.created_at),
  };
};

/**
 * The HTTP client. `secretKey` is `FLUTTERWAVE_SECRET_KEY`; empty, every call throws
 * `FlutterwaveUnavailableError` and no request is made. `fetch` is injected so tests never reach
 * the network.
 */
interface ClientOptions {
  secretKey: string;
  fetch?: typeof fetch;
  /** The timeout of one call, or a reader of `vendors.flutterwave.timeout_ms` (P-1005). */
  timeoutMs?: TimeoutOption;
}

/** One authorised request to Flutterwave, with the timeout; no key, no request. */
const caller =
  ({ secretKey, fetch: fetcher = fetch, timeoutMs }: ClientOptions) =>
  async (path: string, init: RequestInit = {}): Promise<Response> => {
    if (!secretKey) throw new FlutterwaveUnavailableError('FLUTTERWAVE_SECRET_KEY is not set');
    const ms = await timeoutFor(timeoutMs, FLUTTERWAVE_TIMEOUT_MS);
    try {
      return await fetcher(`${BASE}${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${secretKey}`,
          Accept: 'application/json',
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        },
        signal: AbortSignal.timeout(ms),
      });
    } catch {
      throw new FlutterwaveQueryError(0);
    }
  };

export const createFlutterwaveClient = (options: ClientOptions): FlutterwaveClient => {
  const { secretKey } = options;
  const call = caller(options);
  /** The ids of a listing's items, over at most 10 pages; null when Flutterwave refuses. */
  const idsOf = async (path: string): Promise<string[] | null> => {
    const ids: string[] = [];
    for (let page = 1; page <= 10; page += 1) {
      const res = await call(`${path}&page=${page}`);
      if (!res.ok) return null;
      const body = (await res.json().catch(() => null)) as {
        data?: unknown;
        meta?: { page_info?: { total_pages?: unknown } };
      } | null;
      const items = Array.isArray(body?.data) ? (body.data as Raw[]) : [];
      for (const item of items) {
        if (typeof item.id === 'number' || typeof item.id === 'string') ids.push(String(item.id));
      }
      const pages = Number(body?.meta?.page_info?.total_pages ?? 1);
      if (!(page < pages)) break;
    }
    return ids;
  };
  const subscriptionsPath = (email: string, status: string) =>
    `/subscriptions?email=${encodeURIComponent(email)}&status=${status}`;
  /** Whether the customer's cancelled subscriptions include this one (at most 10 pages). */
  const alreadyCancelled = async (subscriptionId: string, email: string) =>
    ((await idsOf(subscriptionsPath(email, 'cancelled'))) ?? []).includes(subscriptionId);
  return {
    environment: environmentOfKey(secretKey),
    async createPaymentLink(input) {
      const res = await call('/payments', {
        method: 'POST',
        body: JSON.stringify({
          tx_ref: input.txRef,
          amount: input.amountUsdCents / 100,
          currency: 'USD',
          redirect_url: input.redirectUrl,
          customer: { email: input.customerEmail },
          meta: {
            member_id: input.memberId,
            price_id: input.priceId,
            customer_email: input.customerEmail,
            ...(input.deviceId ? { device_id: input.deviceId } : {}),
            ...(input.change
              ? {
                  change: input.change.kind,
                  from_subscription: input.change.fromSubscription,
                  amount_due: String(input.change.amountDueUsdCents),
                }
              : {}),
          },
          payment_options: 'card, banktransfer, ussd',
          ...(input.paymentPlan ? { payment_plan: input.paymentPlan } : {}),
        }),
      });
      if (!res.ok) throw new FlutterwaveQueryError(res.status);
      const body = (await res.json().catch(() => null)) as { data?: { link?: unknown } } | null;
      const link = str(body?.data?.link);
      if (!link) throw new FlutterwaveQueryError(res.status);
      return link;
    },
    async verifyByReference(txRef) {
      const res = await call(
        `/transactions/verify_by_reference?tx_ref=${encodeURIComponent(txRef)}`,
      );
      if (res.status === 404) return null;
      if (!res.ok) throw new FlutterwaveQueryError(res.status);
      const parsed = parseVerified(await res.json().catch(() => null));
      if (!parsed) throw new FlutterwaveQueryError(res.status);
      return parsed;
    },
    async cancelSubscription(subscriptionId, customerEmail) {
      // Flutterwave's subscription ids are integers; anything else was never theirs.
      if (!/^[0-9]+$/.test(subscriptionId)) throw new FlutterwaveQueryError(404);
      const res = await call(`/subscriptions/${subscriptionId}/cancel`, { method: 'PUT' });
      if (res.ok) return;
      if (customerEmail && (await alreadyCancelled(subscriptionId, customerEmail))) return;
      throw new FlutterwaveQueryError(res.status);
    },
    async subscriptionOf(transactionId) {
      const res = await call(`/subscriptions?transaction_id=${encodeURIComponent(transactionId)}`);
      if (!res.ok) throw new FlutterwaveQueryError(res.status);
      const body = (await res.json().catch(() => null)) as { data?: unknown } | null;
      const first = Array.isArray(body?.data) ? (body.data[0] as Raw | undefined) : undefined;
      const id = first?.id;
      return typeof id === 'number' || typeof id === 'string' ? String(id) : null;
    },
    async verifyById(transactionId) {
      // Flutterwave's transaction ids are integers; anything else was never theirs.
      if (!/^[0-9]+$/.test(transactionId)) return null;
      const res = await call(`/transactions/${transactionId}/verify`);
      if (res.status === 404) return null;
      if (!res.ok) throw new FlutterwaveQueryError(res.status);
      const parsed = parseVerified(await res.json().catch(() => null));
      if (!parsed) throw new FlutterwaveQueryError(res.status);
      return parsed;
    },
    async subscriptionIdsOf(customerEmail, status) {
      const ids = await idsOf(subscriptionsPath(customerEmail, status));
      if (ids === null) throw new FlutterwaveQueryError(502);
      return ids;
    },
    async chargeIdsOf(customerEmail, from, to) {
      const ids = await idsOf(
        `/transactions?customer_email=${encodeURIComponent(customerEmail)}&from=${from}&to=${to}`,
      );
      if (ids === null) throw new FlutterwaveQueryError(502);
      return ids;
    },
  };
};

/** What our pending row expects of a payment before anything is granted. */
export interface PendingPayment {
  txRef: string;
  amountUsdCents: number;
  memberEmail: string;
  environment: FlutterwaveEnvironment;
}

/**
 * Why a verified payment does not match what we asked for; null when it does. Every field is
 * checked: status, reference, amount, currency, the member, and the environment the deployment
 * runs in (a sandbox payment never grants in production, nor the reverse).
 */
export const mismatchOf = (
  pending: PendingPayment,
  verified: VerifiedPayment,
  deployment: FlutterwaveEnvironment,
): string | null => {
  if (pending.environment !== deployment) return 'environment';
  if (verified.status !== 'successful') return 'status';
  if (verified.txRef !== pending.txRef) return 'reference';
  if (verified.currency !== 'USD') return 'currency';
  if (verified.amountUsdCents !== pending.amountUsdCents) return 'amount';
  if (verified.customerEmail?.toLowerCase() !== pending.memberEmail.toLowerCase())
    return 'customer';
  return null;
};

// ---------------------------------------------------------------------------------------------
// Refunds (MOD-10-API-08a, P-0519; rules 13–15; TRX-308). `POST /v3/transactions/{id}/refund`
// takes the amount (a partial refund) and answers at once; the money arrives in 3–15 working days,
// so its state is asked again with `GET /v3/refunds/{id}` (GAP-MOD10-62: no refund webhook is
// documented).
// ---------------------------------------------------------------------------------------------

export type RefundState = 'pending' | 'succeeded' | 'failed';

export interface FlutterwaveRefunds {
  /** Refunds part or all of a Flutterwave transaction (its numeric `data.id`). */
  refund(input: {
    flutterwaveTransactionId: string;
    amountUsdCents: number;
    comment: string;
  }): Promise<{ refundId: string; state: RefundState }>;
  /** A refund's state now; null when Flutterwave has no such refund. */
  refundState(refundId: string): Promise<RefundState | null>;
  /**
   * The refund we asked for, found by our reference (sent as its `comments`) on the transaction,
   * among the refunds listed since `from` (YYYY-MM-DD; `GET /v3/refunds`); null when none is
   * listed. A lookup, for a request whose answer was lost: never a second request.
   */
  findRefund(input: {
    flutterwaveTransactionId: string;
    reference: string;
    from: string;
  }): Promise<{ refundId: string; state: RefundState } | null>;
}

/** Flutterwave's refund status in ours: `completed…` and `successful` are done; `failed` failed. */
export const refundStateOf = (status: unknown): RefundState => {
  if (typeof status !== 'string') return 'pending';
  const value = status.toLowerCase();
  if (value === 'successful' || value.startsWith('completed')) return 'succeeded';
  if (value === 'failed') return 'failed';
  return 'pending';
};

export const createFlutterwaveRefunds = (options: ClientOptions): FlutterwaveRefunds => {
  const call = caller(options);
  return {
    async refund({ flutterwaveTransactionId, amountUsdCents, comment }) {
      if (!/^[0-9]+$/.test(flutterwaveTransactionId)) throw new FlutterwaveQueryError(404);
      const res = await call(`/transactions/${flutterwaveTransactionId}/refund`, {
        method: 'POST',
        body: JSON.stringify({ amount: amountUsdCents / 100, comments: comment.slice(0, 200) }),
      });
      if (!res.ok) throw new FlutterwaveQueryError(res.status);
      const body = (await res.json().catch(() => null)) as { data?: Raw } | null;
      const id = body?.data?.id;
      if (typeof id !== 'number' && typeof id !== 'string')
        throw new FlutterwaveQueryError(res.status);
      return { refundId: String(id), state: refundStateOf(body?.data?.status) };
    },
    async refundState(refundId) {
      if (!/^[0-9]+$/.test(refundId)) return null;
      const res = await call(`/refunds/${refundId}`);
      if (res.status === 404 || res.status === 400) return null;
      if (!res.ok) throw new FlutterwaveQueryError(res.status);
      const body = (await res.json().catch(() => null)) as { data?: Raw } | null;
      if (!body?.data) throw new FlutterwaveQueryError(res.status);
      return refundStateOf(body.data.status);
    },
    async findRefund({ flutterwaveTransactionId, reference, from }) {
      for (let page = 1; page <= 10; page += 1) {
        const res = await call(`/refunds?from=${encodeURIComponent(from)}&page=${page}`);
        if (!res.ok) throw new FlutterwaveQueryError(res.status);
        const body = (await res.json().catch(() => null)) as {
          data?: unknown;
          meta?: { page_info?: { total_pages?: unknown } };
        } | null;
        if (!body || !Array.isArray(body.data)) throw new FlutterwaveQueryError(res.status);
        const found = (body.data as Raw[]).find(
          (item) =>
            (item.comment === reference || item.comments === reference) &&
            String(item.transaction_id ?? item.tx_id) === flutterwaveTransactionId,
        );
        if (found && (typeof found.id === 'number' || typeof found.id === 'string')) {
          return { refundId: String(found.id), state: refundStateOf(found.status) };
        }
        const pages = Number(body.meta?.page_info?.total_pages ?? 1);
        if (!(page < pages)) return null;
      }
      return null;
    },
  };
};

// ---------------------------------------------------------------------------------------------
// Chargebacks (MOD-10-API-08b, P-0520; rule 23; TRX-308; GAP-MOD10-63). `GET /v3/chargebacks` lists
// them (statuses `initiated`, `accepted`, `declined`, `won`, `lost`; `due_date` for the evidence);
// `PUT /v3/chargebacks/{id}` accepts or declines one with a comment. No chargeback webhook is
// documented, so `billing.disputes_sync` lists them hourly.
// ---------------------------------------------------------------------------------------------

export interface Chargeback {
  id: string;
  amountUsdCents: number | null;
  status: string;
  stage: string | null;
  dueDate: string | null;
  txRef: string | null;
  /** Flutterwave's numeric id of the charged transaction. */
  transactionId: string | null;
  comment: string | null;
}

export interface FlutterwaveChargebacks {
  /** One page of the chargebacks opened since `from` (YYYY-MM-DD). */
  list(page: number, from: string): Promise<{ items: Chargeback[]; totalPages: number }>;
  /** One chargeback by its id (`GET /v3/chargebacks?id=`), or null when Flutterwave shows none. */
  find(chargebackId: string): Promise<Chargeback | null>;
  decide(chargebackId: string, action: 'accept' | 'decline', comment: string): Promise<void>;
}

const chargebackOf = (raw: Raw): Chargeback | null => {
  const id = raw.id;
  if (typeof id !== 'number' && typeof id !== 'string') return null;
  const status = str(raw.status);
  if (!status) return null;
  const tx = raw.transaction_id;
  return {
    id: String(id),
    amountUsdCents: toCents(raw.amount),
    status: status.toLowerCase(),
    stage: str(raw.stage),
    dueDate: str(raw.due_date),
    txRef: str(raw.tx_ref),
    transactionId: typeof tx === 'number' || typeof tx === 'string' ? String(tx) : null,
    comment: str(raw.comment),
  };
};

export const createFlutterwaveChargebacks = (options: ClientOptions): FlutterwaveChargebacks => {
  const call = caller(options);
  return {
    async list(page, from) {
      const res = await call(`/chargebacks?page=${page}&from=${encodeURIComponent(from)}`);
      if (!res.ok) throw new FlutterwaveQueryError(res.status);
      const body = (await res.json().catch(() => null)) as {
        data?: unknown;
        meta?: { page_info?: { total_pages?: unknown } };
      } | null;
      if (!body || !Array.isArray(body.data)) throw new FlutterwaveQueryError(res.status);
      const items = (body.data as Raw[])
        .map(chargebackOf)
        .filter((c): c is Chargeback => c !== null);
      const pages = Number(body.meta?.page_info?.total_pages ?? 1);
      return { items, totalPages: Number.isSafeInteger(pages) && pages > 0 ? pages : 1 };
    },
    async find(chargebackId) {
      const res = await call(`/chargebacks?id=${encodeURIComponent(chargebackId)}`);
      if (!res.ok) throw new FlutterwaveQueryError(res.status);
      const body = (await res.json().catch(() => null)) as { data?: unknown } | null;
      if (!body || !Array.isArray(body.data)) throw new FlutterwaveQueryError(res.status);
      return (
        (body.data as Raw[])
          .map(chargebackOf)
          .find((c): c is Chargeback => c !== null && c.id === chargebackId) ?? null
      );
    },
    async decide(chargebackId, action, comment) {
      const res = await call(`/chargebacks/${encodeURIComponent(chargebackId)}`, {
        method: 'PUT',
        body: JSON.stringify({ action, comment: comment.slice(0, 500) }),
      });
      if (!res.ok) throw new FlutterwaveQueryError(res.status);
    },
  };
};
