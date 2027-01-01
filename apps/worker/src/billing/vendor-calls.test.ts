import { describe, expect, test } from 'bun:test';
import type { FlutterwaveClient, VerifiedPayment } from '@1minitman/billing';
import {
  callName,
  MAX_VENDOR_CALLS,
  memoFlutterwave,
  NeedVendorCall,
  VendorCalls,
  VendorCallsExceededError,
} from './vendor-calls';

// P-1405 (TRX-1180) and P-1407 (TRX-1182): the memo behind billing.sync's vendor calls. A call it
// lacks stops the attempt (NeedVendorCall); made outside, its answer or its error is given to every
// later attempt. A write is keyed on the state it was decided on; one the final attempt did not
// reach is reported.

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

/** Runs `attempt` as billing.sync does: each missing call made outside, then the attempt again. */
const settle = async <T>(memo: VendorCalls, attempt: () => Promise<T>) => {
  for (let i = 0; ; i += 1) {
    memo.begin();
    try {
      return { value: await attempt(), attempts: i + 1 };
    } catch (error) {
      if (!(error instanceof NeedVendorCall)) throw error;
      await memo.make(error);
    }
  }
};

describe('VendorCalls (P-1405, P-1407)', () => {
  test('a missing read stops the attempt without calling the vendor; made once, then answered from the memo', async () => {
    const { calls, client } = counting();
    const memo = new VendorCalls();
    const fw = memoFlutterwave(client, memo);
    const first = await fw.verifyByReference('ref-1').catch((error: unknown) => error);
    expect(first).toBeInstanceOf(NeedVendorCall);
    expect((first as NeedVendorCall).kind).toBe('read');
    expect(calls).toEqual([]);
    const { value, attempts } = await settle(memo, async () => {
      const verified = await fw.verifyByReference('ref-1');
      const again = await fw.verifyByReference('ref-1');
      const sub = await fw.subscriptionOf(verified!.id);
      return { same: verified === again, sub };
    });
    expect(value).toEqual({ same: true, sub: 'sub-101' });
    // One attempt per call it needed, and one that committed.
    expect(attempts).toBe(3);
    expect(calls).toEqual(['verify:ref-1', 'subscriptionOf:101']);
    expect(memo.size).toBe(2);
  });

  test('the arguments are part of the key: another reference is another read', async () => {
    const { calls, client } = counting();
    const memo = new VendorCalls();
    const fw = memoFlutterwave(client, memo);
    const { value } = await settle(memo, async () => [
      await fw.verifyByReference('ref-1'),
      await fw.verifyByReference('ref-2'),
    ]);
    expect(value).toEqual([payment, null]);
    expect(calls).toEqual(['verify:ref-1', 'verify:ref-2']);
  });

  test("a vendor's error is kept and thrown again inside each later attempt, where the event's own handling sees it", async () => {
    const { calls, client } = counting();
    const memo = new VendorCalls();
    const fw = memoFlutterwave(client, memo);
    const outcome = await settle(memo, () => fw.verifyById('7')).catch((error: Error) => error);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toBe('timed out');
    expect(calls).toEqual(['verifyById:7']);
    memo.begin();
    await expect(fw.verifyById('7')).rejects.toThrow('timed out');
    expect(calls).toEqual(['verifyById:7']);
  });

  test('a write is made between attempts, once; the replay takes its answer and reports nothing unused', async () => {
    const { calls, client } = counting();
    const memo = new VendorCalls();
    const fw = memoFlutterwave(client, memo);
    const first = await fw
      .cancelSubscription('55', 'a@example.invalid', 'v1')
      .catch((error: unknown) => error);
    expect(first).toBeInstanceOf(NeedVendorCall);
    expect((first as NeedVendorCall).kind).toBe('write');
    expect(calls).toEqual([]);
    const { attempts } = await settle(memo, async () => {
      await fw.verifyByReference('ref-1');
      await fw.cancelSubscription('55', 'a@example.invalid', 'v1');
    });
    expect(attempts).toBe(3);
    expect(calls).toEqual(['verify:ref-1', 'cancel:55']);
    expect(memo.unusedWrites()).toEqual([]);
  });

  test('a write decided on a state that changed is a new write; the earlier one is reported unused', async () => {
    const { calls, client } = counting();
    const memo = new VendorCalls();
    const fw = memoFlutterwave(client, memo);
    let version = 'v1';
    let attempt = 0;
    await settle(memo, async () => {
      attempt += 1;
      // Between the first write and its replay, another request changed the subscription.
      if (attempt === 2) version = 'v2';
      await fw.cancelSubscription('55', null, version);
    });
    expect(calls).toEqual(['cancel:55', 'cancel:55']);
    expect(memo.unusedWrites().map(callName)).toEqual(['fw.cancelSubscription']);
    // No argument of the call reaches the name.
    expect(callName(memo.unusedWrites()[0]!)).not.toContain('55');
  });

  test('has(): the refund path asks whether this run made a call itself', async () => {
    const { client } = counting();
    const memo = new VendorCalls();
    const fw = memoFlutterwave(client, memo);
    await settle(memo, () => fw.subscriptionOf('9'));
    expect(memo.has('fw.subscriptionOf:["9"]')).toBe(true);
    expect(memo.has('fw.subscriptionOf:["8"]')).toBe(false);
  });

  test(`more than ${MAX_VENDOR_CALLS} distinct calls for one event stop it`, async () => {
    const { client } = counting();
    const memo = new VendorCalls();
    const fw = memoFlutterwave(client, memo);
    let n = 0;
    const outcome = await settle(memo, async () => {
      for (;;) await fw.subscriptionOf(String((n += 1)));
    }).catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(VendorCallsExceededError);
    expect((outcome as VendorCallsExceededError).code).toBe('vendor_calls_exceeded');
    expect(memo.size).toBe(MAX_VENDOR_CALLS);
  });
});
