import { describe, expect, test } from 'bun:test';
import {
  createFlutterwaveRefunds,
  FlutterwaveQueryError,
  FlutterwaveUnavailableError,
  refundStateOf,
} from './flutterwave/client';
import {
  createRevenueCatRefunds,
  RevenueCatQueryError,
  RevenueCatUnavailableError,
} from './revenuecat/client';

// MOD-10-API-08a (P-0519; rules 13–15; TRX-308): the refund calls, over a recording fetch. The
// keys are test values; no request leaves the process.

const KEY = 'FLWSECK_TEST-not-a-real-key-X';
const record = (answer: Response | (() => Response)) => {
  const calls: { url: string; method: string; body: unknown; auth: string | null }[] = [];
  const fetcher = ((url: string, init?: RequestInit) => {
    calls.push({
      url,
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(String(init.body)) : null,
      auth: new Headers(init?.headers).get('authorization'),
    });
    return Promise.resolve(typeof answer === 'function' ? answer() : answer.clone());
  }) as typeof fetch;
  return { calls, fetcher };
};

describe('Flutterwave refunds', () => {
  test('a refund names the transaction and the amount in major units; its id and state come back', async () => {
    const { calls, fetcher } = record(
      Response.json({ status: 'success', data: { id: 9001, status: 'completed' } }),
    );
    const refunds = createFlutterwaveRefunds({ secretKey: KEY, fetch: fetcher });
    expect(
      await refunds.refund({
        flutterwaveTransactionId: '4242',
        amountUsdCents: 250,
        comment: 'RF-7',
      }),
    ).toEqual({ refundId: '9001', state: 'succeeded' });
    expect(calls).toEqual([
      {
        url: 'https://api.flutterwave.com/v3/transactions/4242/refund',
        method: 'POST',
        body: { amount: 2.5, comments: 'RF-7' },
        auth: `Bearer ${KEY}`,
      },
    ]);
  });

  test('a refund is asked about again by its id; none, refused or unreadable answers are told apart', async () => {
    const states = [
      [Response.json({ data: { status: 'completed-mpgs' } }), 'succeeded'],
      [Response.json({ data: { status: 'pending' } }), 'pending'],
      [Response.json({ data: { status: 'failed' } }), 'failed'],
      [new Response('{}', { status: 404 }), null],
      [new Response('{}', { status: 400 }), null],
    ] as const;
    for (const [answer, state] of states) {
      const refunds = createFlutterwaveRefunds({ secretKey: KEY, fetch: record(answer).fetcher });
      expect(await refunds.refundState('9001')).toBe(state);
    }
    const refunds = createFlutterwaveRefunds({
      secretKey: KEY,
      fetch: record(Response.json({})).fetcher,
    });
    expect(await refunds.refundState('not-ours')).toBeNull();
    await expect(refunds.refundState('9001')).rejects.toBeInstanceOf(FlutterwaveQueryError);
    const down = createFlutterwaveRefunds({
      secretKey: KEY,
      fetch: record(new Response('', { status: 502 })).fetcher,
    });
    await expect(down.refundState('9001')).rejects.toBeInstanceOf(FlutterwaveQueryError);
  });

  test('no key: no request; a refusal, an unreadable answer or a non-Flutterwave id is a query error', async () => {
    const { calls, fetcher } = record(Response.json({}));
    const off = createFlutterwaveRefunds({ secretKey: '', fetch: fetcher });
    await expect(
      off.refund({ flutterwaveTransactionId: '1', amountUsdCents: 100, comment: 'x' }),
    ).rejects.toBeInstanceOf(FlutterwaveUnavailableError);
    expect(calls).toEqual([]);
    for (const answer of [new Response('{}', { status: 400 }), Response.json({ data: {} })]) {
      const refunds = createFlutterwaveRefunds({ secretKey: KEY, fetch: record(answer).fetcher });
      await expect(
        refunds.refund({ flutterwaveTransactionId: '1', amountUsdCents: 100, comment: 'x' }),
      ).rejects.toBeInstanceOf(FlutterwaveQueryError);
    }
    const refunds = createFlutterwaveRefunds({ secretKey: KEY, fetch: fetcher });
    await expect(
      refunds.refund({ flutterwaveTransactionId: 'fw-tx:1', amountUsdCents: 100, comment: 'x' }),
    ).rejects.toBeInstanceOf(FlutterwaveQueryError);
    expect(calls).toEqual([]);
  });

  test('a lost answer: our refund is found by its reference on the transaction, over the pages; or not', async () => {
    const pages = [
      Response.json({
        data: [{ id: 1, comment: 'RF-7', transaction_id: 999, status: 'completed' }],
        meta: { page_info: { total_pages: 2 } },
      }),
      Response.json({
        data: [{ id: 9001, comments: 'RF-7', tx_id: 4242, status: 'pending' }],
        meta: { page_info: { total_pages: 2 } },
      }),
    ];
    const urls: string[] = [];
    const refunds = createFlutterwaveRefunds({
      secretKey: KEY,
      fetch: ((url: string) => {
        urls.push(url);
        return Promise.resolve(pages.shift() ?? Response.json({ data: [] }));
      }) as typeof fetch,
    });
    expect(
      await refunds.findRefund({
        flutterwaveTransactionId: '4242',
        reference: 'RF-7',
        from: '2026-12-13',
      }),
    ).toEqual({ refundId: '9001', state: 'pending' });
    expect(urls).toEqual([
      'https://api.flutterwave.com/v3/refunds?from=2026-12-13&page=1',
      'https://api.flutterwave.com/v3/refunds?from=2026-12-13&page=2',
    ]);
    const none = createFlutterwaveRefunds({
      secretKey: KEY,
      fetch: record(Response.json({ data: [{ id: 2, comment: 'RF-8', transaction_id: 4242 }] }))
        .fetcher,
    });
    expect(
      await none.findRefund({
        flutterwaveTransactionId: '4242',
        reference: 'RF-7',
        from: '2026-12-13',
      }),
    ).toBeNull();
    for (const answer of [new Response('', { status: 503 }), Response.json({ data: 'x' })]) {
      const broken = createFlutterwaveRefunds({ secretKey: KEY, fetch: record(answer).fetcher });
      await expect(
        broken.findRefund({
          flutterwaveTransactionId: '4242',
          reference: 'RF-7',
          from: '2026-12-13',
        }),
      ).rejects.toBeInstanceOf(FlutterwaveQueryError);
    }
  });

  test('states: done, failed, otherwise still pending', () => {
    expect(
      ['successful', 'Completed', 'completed-mpgs', 'failed', 'pending', 7, null].map(
        refundStateOf,
      ),
    ).toEqual(['succeeded', 'succeeded', 'succeeded', 'failed', 'pending', 'pending', 'pending']);
  });
});

describe('RevenueCat refunds (Google Play)', () => {
  test('refund and revoke one store transaction of the app user', async () => {
    const { calls, fetcher } = record(Response.json({ subscriber: {} }));
    const refunds = createRevenueCatRefunds({ apiKey: 'sk_test_not_real', fetch: fetcher });
    await refunds.refundGooglePurchase('a b', 'GPA.1234-5678');
    expect(calls).toEqual([
      {
        url: 'https://api.revenuecat.com/v1/subscribers/a%20b/transactions/GPA.1234-5678/refund',
        method: 'POST',
        body: null,
        auth: 'Bearer sk_test_not_real',
      },
    ]);
  });

  test('no key: no request; a refusal or a network failure is a query error', async () => {
    const { calls, fetcher } = record(Response.json({}));
    await expect(
      createRevenueCatRefunds({ apiKey: '', fetch: fetcher }).refundGooglePurchase('u', 't'),
    ).rejects.toBeInstanceOf(RevenueCatUnavailableError);
    expect(calls).toEqual([]);
    const refused = createRevenueCatRefunds({
      apiKey: 'sk_test_not_real',
      fetch: record(new Response('', { status: 400 })).fetcher,
    });
    await expect(refused.refundGooglePurchase('u', 't')).rejects.toBeInstanceOf(
      RevenueCatQueryError,
    );
    const broken = createRevenueCatRefunds({
      apiKey: 'sk_test_not_real',
      fetch: (() => Promise.reject(new Error('reset'))) as unknown as typeof fetch,
    });
    await expect(broken.refundGooglePurchase('u', 't')).rejects.toBeInstanceOf(
      RevenueCatQueryError,
    );
  });
});
