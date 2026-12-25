import { describe, expect, test } from 'bun:test';
import {
  createFlutterwaveClient,
  environmentOfKey,
  FLUTTERWAVE_TIMEOUT_MS,
  FlutterwaveQueryError,
  FlutterwaveUnavailableError,
  mismatchOf,
  parseVerified,
  toCents,
  type VerifiedPayment,
} from './client';

// MOD-10-API-04a (P-0512): the Flutterwave client against mocked HTTP only (no network, no vendor
// settings from the environment), and the match rule that decides whether a payment counts.

const TEST_KEY = 'FLWSECK_TEST-not-a-real-key';
const LIVE_KEY = 'FLWSECK-not-a-real-key';

const verifiedBody = (extra: Record<string, unknown> = {}) => ({
  status: 'success',
  data: {
    id: 4242,
    tx_ref: 'fw.abc',
    status: 'successful',
    amount: 2.5,
    currency: 'USD',
    customer: { email: 'member@example.test' },
    payment_type: 'card',
    card: { token: 'flw-t1-tok', last_4digits: '4081', type: 'VISA', expiry: '09/31' },
    meta: { member_id: 'm-1', price_id: 'p-1', customer_email: 'member@example.test' },
    created_at: '2026-12-14T10:00:00.000Z',
    ...extra,
  },
});

const recorder = (answer: Response | (() => Promise<Response>)) => {
  const calls: { url: string; method: string; auth: string | null; body: unknown }[] = [];
  const fetcher = ((url: string, init?: RequestInit) => {
    calls.push({
      url,
      method: init?.method ?? 'GET',
      auth: new Headers(init?.headers).get('authorization'),
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    return typeof answer === 'function' ? answer() : Promise.resolve(answer.clone());
  }) as typeof fetch;
  return { calls, fetcher };
};

describe('the Flutterwave client', () => {
  test('a hosted checkout link: our reference, USD amount, member and price in meta', async () => {
    const { calls, fetcher } = recorder(
      Response.json({ status: 'success', data: { link: 'https://checkout.example/pay/1' } }),
    );
    const client = createFlutterwaveClient({ secretKey: TEST_KEY, fetch: fetcher });
    const link = await client.createPaymentLink({
      txRef: 'fw.abc',
      amountUsdCents: 975,
      redirectUrl: 'https://web.example/billing/return',
      customerEmail: 'member@example.test',
      paymentPlan: '12345',
      memberId: 'm-1',
      priceId: 'p-1',
    });
    expect(link).toBe('https://checkout.example/pay/1');
    expect(calls).toEqual([
      {
        url: 'https://api.flutterwave.com/v3/payments',
        method: 'POST',
        auth: `Bearer ${TEST_KEY}`,
        body: {
          tx_ref: 'fw.abc',
          amount: 9.75,
          currency: 'USD',
          redirect_url: 'https://web.example/billing/return',
          customer: { email: 'member@example.test' },
          meta: { member_id: 'm-1', price_id: 'p-1', customer_email: 'member@example.test' },
          payment_options: 'card, banktransfer, ussd',
          payment_plan: '12345',
        },
      },
    ]);
  });

  test('verification by reference reads the payment, the masked card and our meta', async () => {
    const { calls, fetcher } = recorder(Response.json(verifiedBody()));
    const client = createFlutterwaveClient({ secretKey: TEST_KEY, fetch: fetcher });
    expect(await client.verifyByReference('fw.a b')).toEqual({
      id: '4242',
      txRef: 'fw.abc',
      status: 'successful',
      amountUsdCents: 250,
      currency: 'USD',
      customerEmail: 'member@example.test',
      paymentType: 'card',
      card: { token: 'flw-t1-tok', last4: '4081', brand: 'VISA', expiry: '09/31' },
      memberId: 'm-1',
      priceId: 'p-1',
      metaEmail: 'member@example.test',
      deviceId: null,
      change: null,
      createdAt: '2026-12-14T10:00:00.000Z',
    });
    expect(calls[0]?.url).toBe(
      'https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=fw.a%20b',
    );
  });

  test('the subscription a payment started', async () => {
    const { calls, fetcher } = recorder(Response.json({ data: [{ id: 77 }] }));
    const client = createFlutterwaveClient({ secretKey: TEST_KEY, fetch: fetcher });
    expect(await client.subscriptionOf('4242')).toBe('77');
    expect(calls[0]?.url).toBe('https://api.flutterwave.com/v3/subscriptions?transaction_id=4242');
    const none = createFlutterwaveClient({
      secretKey: TEST_KEY,
      fetch: recorder(Response.json({ data: [] })).fetcher,
    });
    expect(await none.subscriptionOf('1')).toBeNull();
    const down = createFlutterwaveClient({
      secretKey: TEST_KEY,
      fetch: recorder(new Response('', { status: 500 })).fetcher,
    });
    await expect(down.subscriptionOf('1')).rejects.toBeInstanceOf(FlutterwaveQueryError);
  });

  test('P-0516: a change carries its kind, the subscription it changes and the amount due in meta', async () => {
    const { calls, fetcher } = recorder(
      Response.json({ data: { link: 'https://checkout.example/2' } }),
    );
    const client = createFlutterwaveClient({ secretKey: TEST_KEY, fetch: fetcher });
    await client.createPaymentLink({
      txRef: 'fw.up',
      amountUsdCents: 808,
      redirectUrl: 'https://web.example/billing/return',
      customerEmail: 'member@example.test',
      paymentPlan: '3807',
      memberId: 'm-1',
      priceId: 'p-gold',
      // P-0535: the checkout session's device, as purchase evidence.
      deviceId: 'd-1',
      change: { kind: 'upgrade', fromSubscription: 's-1', amountDueUsdCents: 808 },
    });
    expect((calls[0]?.body as { meta: unknown; amount: number }).meta).toEqual({
      member_id: 'm-1',
      price_id: 'p-gold',
      customer_email: 'member@example.test',
      device_id: 'd-1',
      change: 'upgrade',
      from_subscription: 's-1',
      amount_due: '808',
    });
    expect(
      parseVerified(verifiedBody({ meta: { member_id: 'm-1', price_id: 'p-1', device_id: 'd-1' } }))
        ?.deviceId,
    ).toBe('d-1');
    const change = (meta: Record<string, unknown>) =>
      parseVerified(verifiedBody({ meta: { member_id: 'm-1', price_id: 'p-1', ...meta } }))?.change;
    expect(change({ change: 'renewal', from_subscription: 's-2', amount_due: '250' })).toEqual({
      kind: 'renewal',
      fromSubscription: 's-2',
      amountDueUsdCents: 250,
    });
    for (const bad of [
      {},
      { change: 'refund', from_subscription: 's', amount_due: '1' },
      { change: 'upgrade', amount_due: '1' },
      { change: 'upgrade', from_subscription: 's', amount_due: '0' },
      { change: 'upgrade', from_subscription: 's', amount_due: '1.5' },
    ]) {
      expect(change(bad)).toBeNull();
    }
  });

  test('P-0516: a subscription is cancelled by its Flutterwave id; any other id is never sent', async () => {
    const { calls, fetcher } = recorder(Response.json({ status: 'success' }));
    const client = createFlutterwaveClient({ secretKey: TEST_KEY, fetch: fetcher });
    await client.cancelSubscription('77');
    expect(calls).toEqual([
      expect.objectContaining({
        url: 'https://api.flutterwave.com/v3/subscriptions/77/cancel',
        method: 'PUT',
      }),
    ]);
    await expect(client.cancelSubscription('fw-tx:9')).rejects.toBeInstanceOf(
      FlutterwaveQueryError,
    );
    expect(calls).toHaveLength(1);
    const down = createFlutterwaveClient({
      secretKey: TEST_KEY,
      fetch: recorder(new Response('', { status: 400 })).fetcher,
    });
    await expect(down.cancelSubscription('77')).rejects.toBeInstanceOf(FlutterwaveQueryError);
  });

  test('P-0516: a refused cancel of a subscription already cancelled counts as done', async () => {
    const pages = [
      Response.json({
        data: [{ id: 12, status: 'cancelled' }],
        meta: { page_info: { total_pages: 2 } },
      }),
      Response.json({
        data: [{ id: 77, status: 'cancelled' }],
        meta: { page_info: { total_pages: 2 } },
      }),
    ];
    const calls: string[] = [];
    const fetcher = ((url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (init?.method === 'PUT') return Promise.resolve(new Response('{}', { status: 400 }));
      return Promise.resolve(pages.shift() ?? Response.json({ data: [] }));
    }) as typeof fetch;
    const client = createFlutterwaveClient({ secretKey: TEST_KEY, fetch: fetcher });
    await client.cancelSubscription('77', 'member+x@example.test');
    expect(calls).toEqual([
      'PUT https://api.flutterwave.com/v3/subscriptions/77/cancel',
      'GET https://api.flutterwave.com/v3/subscriptions?email=member%2Bx%40example.test&status=cancelled&page=1',
      'GET https://api.flutterwave.com/v3/subscriptions?email=member%2Bx%40example.test&status=cancelled&page=2',
    ]);
    // Not among them, or the list itself fails: the refusal stands.
    for (const list of [Response.json({ data: [{ id: 5 }] }), new Response('', { status: 500 })]) {
      const other = createFlutterwaveClient({
        secretKey: TEST_KEY,
        fetch: ((_url: string, init?: RequestInit) =>
          Promise.resolve(
            init?.method === 'PUT' ? new Response('{}', { status: 400 }) : list.clone(),
          )) as typeof fetch,
      });
      await expect(other.cancelSubscription('77', 'a@example.test')).rejects.toBeInstanceOf(
        FlutterwaveQueryError,
      );
    }
  });

  test('no key: no request, unavailable; errors, unreadable bodies and timeouts are query errors', async () => {
    const { calls, fetcher } = recorder(Response.json({}));
    const off = createFlutterwaveClient({ secretKey: '', fetch: fetcher });
    await expect(off.verifyByReference('r')).rejects.toBeInstanceOf(FlutterwaveUnavailableError);
    await expect(
      off.createPaymentLink({
        txRef: 'r',
        amountUsdCents: 100,
        redirectUrl: 'https://web.example',
        customerEmail: 'a@example.test',
        memberId: 'm',
        priceId: 'p',
      }),
    ).rejects.toBeInstanceOf(FlutterwaveUnavailableError);
    expect(calls).toEqual([]);
    const missing = createFlutterwaveClient({
      secretKey: TEST_KEY,
      fetch: recorder(new Response('', { status: 404 })).fetcher,
    });
    expect(await missing.verifyByReference('r')).toBeNull();
    for (const answer of [new Response('', { status: 500 }), new Response('not json')]) {
      const client = createFlutterwaveClient({
        secretKey: TEST_KEY,
        fetch: recorder(answer).fetcher,
      });
      await expect(client.verifyByReference('r')).rejects.toBeInstanceOf(FlutterwaveQueryError);
      await expect(
        client.createPaymentLink({
          txRef: 'r',
          amountUsdCents: 100,
          redirectUrl: 'https://web.example',
          customerEmail: 'a@example.test',
          memberId: 'm',
          priceId: 'p',
        }),
      ).rejects.toBeInstanceOf(FlutterwaveQueryError);
    }
    expect(FLUTTERWAVE_TIMEOUT_MS).toBe(10_000);
    const hanging = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      })) as typeof fetch;
    const slow = createFlutterwaveClient({ secretKey: TEST_KEY, fetch: hanging, timeoutMs: 20 });
    await expect(slow.verifyByReference('r')).rejects.toBeInstanceOf(FlutterwaveQueryError);
  });

  test('vendors.flutterwave.timeout_ms is read on every call (P-1005)', async () => {
    // Answers 404 after 60 ms unless the call's signal aborts first.
    const aborted: boolean[] = [];
    const slow = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => {
          aborted.push(false);
          resolve(new Response('{}', { status: 404 }));
        }, 60);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          aborted.push(true);
          reject(new Error('aborted'));
        });
      })) as typeof fetch;
    let current = 1000;
    let reads = 0;
    const timeoutMs = () => {
      reads += 1;
      return Promise.resolve(current);
    };
    const client = createFlutterwaveClient({ secretKey: TEST_KEY, fetch: slow, timeoutMs });
    expect(await client.verifyByReference('r')).toBeNull();
    current = 20;
    await expect(client.verifyByReference('r')).rejects.toBeInstanceOf(FlutterwaveQueryError);
    expect([reads, aborted]).toEqual([2, [false, true]]);
  });

  test('test keys are the sandbox; amounts in major units become cents without drift', () => {
    expect([environmentOfKey(TEST_KEY), environmentOfKey(LIVE_KEY)]).toEqual([
      'sandbox',
      'production',
    ]);
    expect(createFlutterwaveClient({ secretKey: LIVE_KEY }).environment).toBe('production');
    expect([toCents(8.08), toCents(9.75), toCents(0.1 + 0.2), toCents('1'), toCents(NaN)]).toEqual([
      808,
      975,
      30,
      null,
      null,
    ]);
  });

  test('a card is kept only as Flutterwave masks it; anything unreadable is not a payment', () => {
    expect(
      parseVerified(verifiedBody({ card: { token: 't', last_4digits: '12' } }))?.card,
    ).toBeNull();
    expect(parseVerified(verifiedBody({ card: null }))?.card).toBeNull();
    expect(parseVerified(verifiedBody({ id: null }))).toBeNull();
    expect(parseVerified(verifiedBody({ amount: '2.50' }))).toBeNull();
    expect(parseVerified({})).toBeNull();
  });
});

describe('what counts as paid', () => {
  const pending = {
    txRef: 'fw.abc',
    amountUsdCents: 250,
    memberEmail: 'Member@Example.test',
    environment: 'sandbox' as const,
  };
  const verified = parseVerified(verifiedBody()) as VerifiedPayment;

  test('the matching payment counts (e-mail compared without case)', () => {
    expect(mismatchOf(pending, verified, 'sandbox')).toBeNull();
  });

  test('each field that differs refuses it', () => {
    expect(mismatchOf(pending, verified, 'production')).toBe('environment');
    expect(mismatchOf(pending, { ...verified, status: 'failed' }, 'sandbox')).toBe('status');
    expect(mismatchOf(pending, { ...verified, txRef: 'fw.other' }, 'sandbox')).toBe('reference');
    expect(mismatchOf(pending, { ...verified, currency: 'NGN' }, 'sandbox')).toBe('currency');
    expect(mismatchOf(pending, { ...verified, amountUsdCents: 249 }, 'sandbox')).toBe('amount');
    expect(mismatchOf(pending, { ...verified, customerEmail: 'x@example.test' }, 'sandbox')).toBe(
      'customer',
    );
    expect(mismatchOf(pending, { ...verified, customerEmail: null }, 'sandbox')).toBe('customer');
  });
});
