import { describe, expect, test } from 'bun:test';
import type { FlutterwaveClient, VerifiedPayment } from '@1minitman/billing';
import {
  MAX_VENDOR_READS,
  memoFlutterwave,
  NeedVendorRead,
  VendorReadAfterWriteError,
  VendorReads,
  VendorReadsExceededError,
} from './vendor-reads';

// P-1405 (TRX-1180): the memo behind billing.sync's vendor reads. A read it lacks stops the attempt
// (NeedVendorRead); made outside, its answer or its error is given to every later attempt; a write
// stays live, and a read asked after one is refused rather than replayed.

const payment = { id: '101', txRef: 'ref-1' } as VerifiedPayment;

const counting = () => {
  const calls: string[] = [];
  const client: FlutterwaveClient = {
    environment: 'sandbox',
    createPaymentLink: () => Promise.resolve('https://example.invalid/pay'),
    verifyByReference: (ref) => {
      calls.push(`verify:${ref}`);
      return Promise.resolve(ref === 'ref-1' ? payment : null);
    },
    verifyById: (id) => {
      calls.push(`verifyById:${id}`);
      return Promise.reject(new Error('timed out'));
    },
    subscriptionOf: (id) => {
      calls.push(`subscriptionOf:${id}`);
      return Promise.resolve(`sub-${id}`);
    },
    subscriptionIdsOf: () => Promise.resolve([]),
    chargeIdsOf: () => Promise.resolve([]),
    cancelSubscription: (id) => {
      calls.push(`cancel:${id}`);
      return Promise.resolve();
    },
  };
  return { calls, client };
};

/** Runs `attempt` as billing.sync does: each missing read made outside, then the attempt again. */
const settle = async <T>(reads: VendorReads, attempt: () => Promise<T>) => {
  for (let i = 0; ; i += 1) {
    reads.begin();
    try {
      return { value: await attempt(), attempts: i + 1 };
    } catch (error) {
      if (!(error instanceof NeedVendorRead)) throw error;
      await reads.fetch(error);
    }
  }
};

describe('VendorReads (P-1405)', () => {
  test('a missing read stops the attempt without calling the vendor; made once, then answered from the memo', async () => {
    const { calls, client } = counting();
    const reads = new VendorReads();
    const fw = memoFlutterwave(client, reads);
    const first = await fw.verifyByReference('ref-1').catch((error: unknown) => error);
    expect(first).toBeInstanceOf(NeedVendorRead);
    expect(calls).toEqual([]);
    const { value, attempts } = await settle(reads, async () => {
      const verified = await fw.verifyByReference('ref-1');
      const again = await fw.verifyByReference('ref-1');
      const sub = await fw.subscriptionOf(verified!.id);
      return { same: verified === again, sub };
    });
    expect(value).toEqual({ same: true, sub: 'sub-101' });
    // One attempt per read it needed, and one that committed.
    expect(attempts).toBe(3);
    expect(calls).toEqual(['verify:ref-1', 'subscriptionOf:101']);
    expect(reads.size).toBe(2);
  });

  test('the arguments are part of the key: another reference is another read', async () => {
    const { calls, client } = counting();
    const reads = new VendorReads();
    const fw = memoFlutterwave(client, reads);
    const { value } = await settle(reads, async () => [
      await fw.verifyByReference('ref-1'),
      await fw.verifyByReference('ref-2'),
    ]);
    expect(value).toEqual([payment, null]);
    expect(calls).toEqual(['verify:ref-1', 'verify:ref-2']);
  });

  test("a vendor's error is kept and thrown again inside each later attempt, where the event's own handling sees it", async () => {
    const { calls, client } = counting();
    const reads = new VendorReads();
    const fw = memoFlutterwave(client, reads);
    const outcome = await settle(reads, () => fw.verifyById('7')).catch((error: Error) => error);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toBe('timed out');
    expect(calls).toEqual(['verifyById:7']);
    // A later attempt of the same event gets the same error, without asking again.
    reads.begin();
    await expect(fw.verifyById('7')).rejects.toThrow('timed out');
    expect(calls).toEqual(['verifyById:7']);
  });

  test('a write is sent live in the attempt; a read the memo lacks after it is refused, never replayed', async () => {
    const { calls, client } = counting();
    const reads = new VendorReads();
    const fw = memoFlutterwave(client, reads);
    reads.begin();
    await fw.cancelSubscription('55', null);
    expect(calls).toEqual(['cancel:55']);
    const refused = await fw.subscriptionOf('55').catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(VendorReadAfterWriteError);
    expect((refused as VendorReadAfterWriteError).code).toBe('vendor_read_after_write');
    expect(calls).toEqual(['cancel:55']);
    // A read already answered is still given after a write; a new attempt starts with no write.
    await settle(reads, () => fw.verifyByReference('ref-1'));
    reads.begin();
    await fw.cancelSubscription('55', null);
    await expect(fw.verifyByReference('ref-1')).resolves.toBe(payment);
  });

  test(`more than ${MAX_VENDOR_READS} distinct reads for one event stop it`, async () => {
    const { client } = counting();
    const reads = new VendorReads();
    const fw = memoFlutterwave(client, reads);
    let n = 0;
    const endless = () => fw.subscriptionOf(String((n += 1)));
    const outcome = await settle(reads, async () => {
      for (;;) await endless();
    }).catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(VendorReadsExceededError);
    expect(reads.size).toBe(MAX_VENDOR_READS);
  });
});
