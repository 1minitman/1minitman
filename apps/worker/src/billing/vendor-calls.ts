import type {
  FlutterwaveChargebacks,
  FlutterwaveClient,
  FlutterwaveRefunds,
  FlutterwaveSubscriptionControl,
  RevenueCatClient,
  RevenueCatRefunds,
} from '@1minitman/billing';

// P-1405 (TRX-1180) and P-1407 (TRX-1182): `billing.sync` never waits on a vendor inside its
// transaction. An event is applied by the same code as before, in a short transaction, against
// clients whose calls come from a memo. A call the memo lacks throws NeedVendorCall: the
// transaction rolls back, the call is made with no transaction open, its answer (or its error)
// goes in the memo, and the event is applied again from the start, against the database as it is
// then. The last attempt finds every answer in the memo and commits without a vendor wait.
//
// Writes go the same way (P-1407; coordinator, 1 Jan 2027). What keeps a write from being made
// twice is each kind's own marker, as before: a refund's `submitted_at`, committed before the call,
// and its lookup on a later run; a chargeback's state read before its decision; and a cancel or
// re-activation, which Flutterwave's client treats as done when it already is. A write is keyed on
// the state it was decided on (`decidedOn`), so an attempt that finds the state changed since does
// not take the earlier answer: it does what the new state calls for, and the earlier write, left
// unused, is reported as `state_changed_after_write`.

/** A vendor call the memo has no answer for yet; thrown inside the transaction, never caught there. */
export class NeedVendorCall extends Error {
  override readonly name = 'NeedVendorCall';
  constructor(
    readonly key: string,
    readonly kind: 'read' | 'write',
    readonly call: () => Promise<unknown>,
  ) {
    super(`vendor ${kind} needed: ${callName(key)}`);
  }
}

/** More distinct calls for one event than any path makes: a loop, never a real event. */
export class VendorCallsExceededError extends Error {
  override readonly name = 'VendorCallsExceededError';
  readonly code = 'vendor_calls_exceeded';
}

/** The most distinct vendor calls one event may make (the longest path makes six reads and one write). */
export const MAX_VENDOR_CALLS = 12;

type Answer = { ok: true; value: unknown } | { ok: false; error: unknown };

/** The answers of one event's vendor calls, kept across its attempts. */
export class VendorCalls {
  readonly #answers = new Map<string, Answer>();
  readonly #writes = new Set<string>();
  #used = new Set<string>();

  /** Called when an attempt starts: it has used no answer yet. */
  begin() {
    this.#used = new Set();
  }

  /** How many distinct calls were made. */
  get size() {
    return this.#answers.size;
  }

  /** Whether this run has the answer to a call already (a write it made itself, say). */
  has(key: string) {
    return this.#answers.has(key);
  }

  /** The writes this run made that the current attempt did not reach: the state changed since. */
  unusedWrites(): string[] {
    return [...this.#writes].filter((key) => !this.#used.has(key));
  }

  /** The memo's answer to a call: its value, or the error the vendor gave, thrown again. */
  answer<T>(key: string, call: () => Promise<T>, kind: 'read' | 'write' = 'read'): Promise<T> {
    this.#used.add(key);
    const known = this.#answers.get(key);
    if (!known) return Promise.reject(new NeedVendorCall(key, kind, call));
    return known.ok ? Promise.resolve(known.value as T) : Promise.reject(known.error);
  }

  /** Makes the call outside any transaction and keeps what it answered, error included. */
  async make(need: NeedVendorCall): Promise<void> {
    if (this.#answers.size >= MAX_VENDOR_CALLS) throw new VendorCallsExceededError();
    if (need.kind === 'write') this.#writes.add(need.key);
    try {
      this.#answers.set(need.key, { ok: true, value: await need.call() });
    } catch (error) {
      this.#answers.set(need.key, { ok: false, error });
    }
  }
}

export const callKey = (name: string, ...args: unknown[]) => `${name}:${JSON.stringify(args)}`;

/** A call's name from its key (`fw.refund`), never its arguments: for logs and the event's log. */
export const callName = (key: string) => key.slice(0, Math.max(key.indexOf(':'), 0));

/** The memo key of a Flutterwave refund, so the refund path can ask whether this run made it. */
export const flutterwaveRefundKey = (input: Parameters<FlutterwaveRefunds['refund']>[0]) =>
  callKey('fw.refund', input);

/** The memo key of a Google Play refund, as above. */
export const googleRefundKey = (appUserId: string, transactionId: string) =>
  callKey('rc.refundGooglePurchase', appUserId, transactionId);

/** Flutterwave with every call from the memo. */
export const memoFlutterwave = (
  client: FlutterwaveClient,
  calls: VendorCalls,
): FlutterwaveClient => ({
  environment: client.environment,
  createPaymentLink: (input) =>
    calls.answer(
      callKey('fw.createPaymentLink', input),
      () => client.createPaymentLink(input),
      'write',
    ),
  verifyByReference: (txRef) =>
    calls.answer(callKey('fw.verifyByReference', txRef), () => client.verifyByReference(txRef)),
  verifyById: (id) => calls.answer(callKey('fw.verifyById', id), () => client.verifyById(id)),
  subscriptionOf: (id) =>
    calls.answer(callKey('fw.subscriptionOf', id), () => client.subscriptionOf(id)),
  subscriptionIdsOf: (email, status) =>
    calls.answer(callKey('fw.subscriptionIdsOf', email, status), () =>
      client.subscriptionIdsOf(email, status),
    ),
  chargeIdsOf: (email, from, to) =>
    calls.answer(callKey('fw.chargeIdsOf', email, from, to), () =>
      client.chargeIdsOf(email, from, to),
    ),
  cancelSubscription: (id, email, decidedOn) =>
    calls.answer(
      callKey('fw.cancelSubscription', id, email ?? null, decidedOn ?? null),
      () => client.cancelSubscription(id, email),
      'write',
    ),
});

/** RevenueCat's subscriber from the memo. */
export const memoRevenueCat = (client: RevenueCatClient, calls: VendorCalls): RevenueCatClient => ({
  subscriber: (appUserId) =>
    calls.answer(callKey('rc.subscriber', appUserId), () => client.subscriber(appUserId)),
});

/** Flutterwave's refunds from the memo, the refund itself included (its marker guards it). */
export const memoFlutterwaveRefunds = (
  refunds: FlutterwaveRefunds,
  calls: VendorCalls,
): FlutterwaveRefunds => ({
  refund: (input) =>
    calls.answer(flutterwaveRefundKey(input), () => refunds.refund(input), 'write'),
  refundState: (id) => calls.answer(callKey('fw.refundState', id), () => refunds.refundState(id)),
  findRefund: (input) =>
    calls.answer(callKey('fw.findRefund', input), () => refunds.findRefund(input)),
});

/** A chargeback's state and its decision from the memo (the state is read before deciding). */
export const memoChargebacks = (
  chargebacks: FlutterwaveChargebacks,
  calls: VendorCalls,
): FlutterwaveChargebacks => ({
  list: (page, from) =>
    calls.answer(callKey('fw.chargebacks.list', page, from), () => chargebacks.list(page, from)),
  find: (id) => calls.answer(callKey('fw.chargebacks.find', id), () => chargebacks.find(id)),
  decide: (id, action, comment) =>
    calls.answer(
      callKey('fw.chargebacks.decide', id, action, comment),
      () => chargebacks.decide(id, action, comment),
      'write',
    ),
});

/** A re-activation from the memo (Flutterwave's client checks the active list first). */
export const memoSubscriptionControl = (
  control: FlutterwaveSubscriptionControl,
  calls: VendorCalls,
): FlutterwaveSubscriptionControl => ({
  activateSubscription: (id, email, decidedOn) =>
    calls.answer(
      callKey('fw.activateSubscription', id, email ?? null, decidedOn ?? null),
      () => control.activateSubscription(id, email),
      'write',
    ),
});

/** A Google Play refund from the memo (its marker guards it). */
export const memoRevenueCatRefunds = (
  refunds: RevenueCatRefunds,
  calls: VendorCalls,
): RevenueCatRefunds => ({
  refundGooglePurchase: (appUserId, transactionId) =>
    calls.answer(
      googleRefundKey(appUserId, transactionId),
      () => refunds.refundGooglePurchase(appUserId, transactionId),
      'write',
    ),
});
