import type {
  FlutterwaveChargebacks,
  FlutterwaveClient,
  FlutterwaveRefunds,
  FlutterwaveSubscriptionControl,
  RevenueCatClient,
  RevenueCatRefunds,
} from '@1minitman/billing';

// P-1405 (TRX-1180): `billing.sync` no longer waits on a vendor inside its transaction. An event
// is applied by the same code as before, in a short transaction, against clients whose reads come
// from a memo. A read the memo lacks throws NeedVendorRead: the transaction rolls back, the read is
// made with no transaction open, its answer (or its error) goes in the memo, and the event is
// applied again from the start, against the database as it is then. The last attempt finds every
// answer in the memo and commits without a vendor wait.
//
// Writes (a subscription's cancel or re-activation, a refund, a chargeback decision) still go to
// the vendor inside the transaction (coordinator, 1 Jan 2027): moving them out needs an intent row
// committed before the call and reconciled after, which is P-1407 (TRX-1182).

/** A vendor read the memo has no answer for yet; thrown inside the transaction, never caught there. */
export class NeedVendorRead extends Error {
  override readonly name = 'NeedVendorRead';
  constructor(
    readonly key: string,
    readonly read: () => Promise<unknown>,
  ) {
    super(`vendor read needed: ${key.split(':')[0]}`);
  }
}

/** More distinct reads for one event than any path makes: a loop, never a real event. */
export class VendorReadsExceededError extends Error {
  override readonly name = 'VendorReadsExceededError';
  readonly code = 'vendor_reads_exceeded';
}

/**
 * A read the memo lacks, asked after this attempt already sent a write: replaying the attempt would
 * send the write again, so the event fails (and is retried by `webhooks.retry`) instead. No path
 * reads after it writes; this keeps it so.
 */
export class VendorReadAfterWriteError extends Error {
  override readonly name = 'VendorReadAfterWriteError';
  readonly code = 'vendor_read_after_write';
}

/** The most distinct vendor reads one event may need (the longest path makes six). */
export const MAX_VENDOR_READS = 12;

type Answer = { ok: true; value: unknown } | { ok: false; error: unknown };

/** The answers of one event's vendor reads, kept across its attempts. */
export class VendorReads {
  readonly #answers = new Map<string, Answer>();
  #wrote = false;

  /** Called when an attempt starts: it has sent no write yet. */
  begin() {
    this.#wrote = false;
  }

  /** Sends a vendor write, live, and notes that this attempt has sent one. */
  write<T>(send: () => Promise<T>): Promise<T> {
    this.#wrote = true;
    return send();
  }

  /** How many distinct reads were made. */
  get size() {
    return this.#answers.size;
  }

  /** The memo's answer to a read: its value, or the error the vendor gave, thrown again. */
  answer<T>(key: string, read: () => Promise<T>): Promise<T> {
    const known = this.#answers.get(key);
    if (!known) {
      return Promise.reject(
        this.#wrote
          ? new VendorReadAfterWriteError(key.split(':')[0])
          : new NeedVendorRead(key, read),
      );
    }
    return known.ok ? Promise.resolve(known.value as T) : Promise.reject(known.error);
  }

  /** Makes the read outside any transaction and keeps what it answered, error included. */
  async fetch(need: NeedVendorRead): Promise<void> {
    if (this.#answers.size >= MAX_VENDOR_READS) throw new VendorReadsExceededError();
    try {
      this.#answers.set(need.key, { ok: true, value: await need.read() });
    } catch (error) {
      this.#answers.set(need.key, { ok: false, error });
    }
  }
}

const keyOf = (name: string, ...args: unknown[]) => `${name}:${JSON.stringify(args)}`;

/** Flutterwave with its reads from the memo; a cancel is still made live, in the transaction. */
export const memoFlutterwave = (
  client: FlutterwaveClient,
  reads: VendorReads,
): FlutterwaveClient => ({
  environment: client.environment,
  createPaymentLink: (input) => reads.write(() => client.createPaymentLink(input)),
  verifyByReference: (txRef) =>
    reads.answer(keyOf('fw.verifyByReference', txRef), () => client.verifyByReference(txRef)),
  verifyById: (id) => reads.answer(keyOf('fw.verifyById', id), () => client.verifyById(id)),
  subscriptionOf: (id) =>
    reads.answer(keyOf('fw.subscriptionOf', id), () => client.subscriptionOf(id)),
  subscriptionIdsOf: (email, status) =>
    reads.answer(keyOf('fw.subscriptionIdsOf', email, status), () =>
      client.subscriptionIdsOf(email, status),
    ),
  chargeIdsOf: (email, from, to) =>
    reads.answer(keyOf('fw.chargeIdsOf', email, from, to), () =>
      client.chargeIdsOf(email, from, to),
    ),
  cancelSubscription: (id, email) => reads.write(() => client.cancelSubscription(id, email)),
});

/** RevenueCat's subscriber from the memo. */
export const memoRevenueCat = (client: RevenueCatClient, reads: VendorReads): RevenueCatClient => ({
  subscriber: (appUserId) =>
    reads.answer(keyOf('rc.subscriber', appUserId), () => client.subscriber(appUserId)),
});

/** A refund's state and a lost answer's lookup from the memo; the refund itself is still live. */
export const memoFlutterwaveRefunds = (
  refunds: FlutterwaveRefunds,
  reads: VendorReads,
): FlutterwaveRefunds => ({
  refund: (input) => reads.write(() => refunds.refund(input)),
  refundState: (id) => reads.answer(keyOf('fw.refundState', id), () => refunds.refundState(id)),
  findRefund: (input) =>
    reads.answer(keyOf('fw.findRefund', input), () => refunds.findRefund(input)),
});

/** A chargeback's state from the memo; the decision is still sent live, in the transaction. */
export const memoChargebacks = (
  chargebacks: FlutterwaveChargebacks,
  reads: VendorReads,
): FlutterwaveChargebacks => ({
  list: (page, from) =>
    reads.answer(keyOf('fw.chargebacks.list', page, from), () => chargebacks.list(page, from)),
  find: (id) => reads.answer(keyOf('fw.chargebacks.find', id), () => chargebacks.find(id)),
  decide: (id, action, comment) => reads.write(() => chargebacks.decide(id, action, comment)),
});

/** A re-activation, still sent live in the transaction (its own active-list check included). */
export const memoSubscriptionControl = (
  control: FlutterwaveSubscriptionControl,
  reads: VendorReads,
): FlutterwaveSubscriptionControl => ({
  activateSubscription: (id, email) => reads.write(() => control.activateSubscription(id, email)),
});

/** A Google Play refund, still sent live in the transaction. */
export const memoRevenueCatRefunds = (
  refunds: RevenueCatRefunds,
  reads: VendorReads,
): RevenueCatRefunds => ({
  refundGooglePurchase: (appUserId, transactionId) =>
    reads.write(() => refunds.refundGooglePurchase(appUserId, transactionId)),
});
