import { describe, expect, test } from 'bun:test';
import {
  createRevenueCatClient,
  parseSubscriber,
  RevenueCatQueryError,
  REVENUECAT_TIMEOUT_MS,
  RevenueCatUnavailableError,
  type ProviderSubscription,
} from './client';
import { eventOf, LIVE_STATUSES, pausedOf, statusOf, transactionKindOf } from './mapping';

// MOD-10-API-03 (P-0508): the RevenueCat client against mocked HTTP only (no network, no vendor
// settings from the environment), and the status and event rules of `billing.sync`.

const KEY = 'test-only-not-a-real-key';
const NOW = new Date('2026-12-14T12:00:00Z');

const sub = (extra: Partial<ProviderSubscription> = {}): ProviderSubscription => ({
  purchasedAt: '2026-12-01T00:00:00Z',
  expiresAt: '2027-01-01T00:00:00Z',
  periodType: 'normal',
  store: 'app_store',
  sandbox: false,
  unsubscribedAt: null,
  billingIssueAt: null,
  gracePeriodExpiresAt: null,
  refundedAt: null,
  ...extra,
});

describe('the RevenueCat client', () => {
  test('re-reads the subscriber with the secret key, from mocked HTTP', async () => {
    const calls: { url: string; auth: string | null }[] = [];
    const client = createRevenueCatClient({
      apiKey: KEY,
      fetch: ((url: string, init?: RequestInit) => {
        calls.push({ url, auth: new Headers(init?.headers).get('authorization') });
        return Promise.resolve(
          Response.json({
            subscriber: {
              subscriptions: {
                'TBD:premium_monthly:app_store': {
                  purchase_date: '2026-12-01T00:00:00Z',
                  expires_date: '2027-01-01T00:00:00Z',
                  period_type: 'trial',
                  store: 'app_store',
                  is_sandbox: true,
                  unsubscribe_detected_at: null,
                },
                'TBD:premium_monthly:google_play': {
                  purchase_date: '2026-12-01T00:00:00Z',
                  expires_date: '2026-12-10T00:00:00Z',
                  store: 'play_store',
                  auto_resume_date: '2027-01-10T00:00:00Z',
                },
                broken: { expires_date: '2027-01-01T00:00:00Z' },
              },
              non_subscriptions: {
                'TBD:black_badge:app_store': [
                  {
                    store_transaction_id: 'tx-1',
                    purchase_date: '2026-12-02T00:00:00Z',
                    store: 'app_store',
                    is_sandbox: false,
                  },
                  { purchase_date: '2026-12-02T00:00:00Z' },
                  // GAP-MOD10-53: the App Store's id as a JSON number reads as its decimal string;
                  // one past exact integers, negative or fractional is left out.
                  { store_transaction_id: 1000000652379790, purchase_date: '2026-12-03T00:00:00Z' },
                  { store_transaction_id: 2 ** 53, purchase_date: '2026-12-04T00:00:00Z' },
                  { store_transaction_id: -1, purchase_date: '2026-12-04T00:00:00Z' },
                  { store_transaction_id: 1.5, purchase_date: '2026-12-04T00:00:00Z' },
                ],
              },
            },
          }),
        );
      }) as typeof fetch,
    });
    const subscriber = await client.subscriber('a b');
    expect(calls).toEqual([
      { url: 'https://api.revenuecat.com/v1/subscribers/a%20b', auth: `Bearer ${KEY}` },
    ]);
    expect(Object.keys(subscriber!.subscriptions)).toEqual([
      'TBD:premium_monthly:app_store',
      'TBD:premium_monthly:google_play',
    ]);
    expect(subscriber!.subscriptions['TBD:premium_monthly:app_store']).toMatchObject({
      periodType: 'trial',
      sandbox: true,
      unsubscribedAt: null,
    });
    // P-1039: a paused Play subscription carries when it resumes; one not paused carries nothing.
    expect(subscriber!.subscriptions['TBD:premium_monthly:app_store']).not.toHaveProperty(
      'autoResumeAt',
    );
    expect(subscriber!.subscriptions['TBD:premium_monthly:google_play']?.autoResumeAt).toBe(
      '2027-01-10T00:00:00Z',
    );
    expect(subscriber!.purchases['TBD:black_badge:app_store']).toEqual([
      {
        storeTransactionId: 'tx-1',
        purchasedAt: '2026-12-02T00:00:00Z',
        store: 'app_store',
        sandbox: false,
      },
      {
        storeTransactionId: '1000000652379790',
        purchasedAt: '2026-12-03T00:00:00Z',
        store: 'unknown',
        sandbox: false,
      },
    ]);
  });

  test('no key: no request, unavailable; 404 is no subscriber; other errors throw', async () => {
    let requested = 0;
    const answer = (res: Response) =>
      (() => {
        requested += 1;
        return Promise.resolve(res);
      }) as unknown as typeof fetch;
    const off = createRevenueCatClient({ apiKey: '', fetch: answer(Response.json({})) });
    await expect(off.subscriber('u')).rejects.toBeInstanceOf(RevenueCatUnavailableError);
    expect(requested).toBe(0);
    const missing = createRevenueCatClient({
      apiKey: KEY,
      fetch: answer(new Response('', { status: 404 })),
    });
    expect(await missing.subscriber('u')).toBeNull();
    const down = createRevenueCatClient({
      apiKey: KEY,
      fetch: answer(new Response('', { status: 500 })),
    });
    await expect(down.subscriber('u')).rejects.toBeInstanceOf(RevenueCatQueryError);
    const garbled = createRevenueCatClient({ apiKey: KEY, fetch: answer(new Response('nope')) });
    await expect(garbled.subscriber('u')).rejects.toBeInstanceOf(RevenueCatQueryError);
    expect(parseSubscriber({})).toBeNull();
  });
});

test('a call that never answers times out as a query error (1MM-STD-16 §6)', async () => {
  expect(REVENUECAT_TIMEOUT_MS).toBe(5_000);
  const hanging = ((_url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    })) as typeof fetch;
  const client = createRevenueCatClient({ apiKey: KEY, fetch: hanging, timeoutMs: 20 });
  await expect(client.subscriber('u')).rejects.toBeInstanceOf(RevenueCatQueryError);
});

test('vendors.revenuecat.timeout_ms is read on every call (P-1005)', async () => {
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
  const client = createRevenueCatClient({ apiKey: KEY, fetch: slow, timeoutMs });
  expect(await client.subscriber('u')).toBeNull();
  current = 20;
  await expect(client.subscriber('u')).rejects.toBeInstanceOf(RevenueCatQueryError);
  expect([reads, aborted]).toEqual([2, [false, true]]);
});

describe('what the provider record means now', () => {
  test('refund, pause, grace, hold, lapse, trial and active', () => {
    expect(statusOf(sub({ refundedAt: '2026-12-10T00:00:00Z' }), NOW, false)).toBe('refunded');
    // A refund wins over a pause.
    expect(statusOf(sub({ refundedAt: '2026-12-10T00:00:00Z' }), NOW, true)).toBe('refunded');
    expect(statusOf(sub(), NOW, true)).toBe('paused');
    expect(
      statusOf(
        sub({
          billingIssueAt: '2026-12-13T00:00:00Z',
          gracePeriodExpiresAt: '2026-12-20T00:00:00Z',
        }),
        NOW,
        false,
      ),
    ).toBe('grace');
    expect(
      statusOf(
        sub({ billingIssueAt: '2026-12-01T00:00:00Z', expiresAt: '2026-12-10T00:00:00Z' }),
        NOW,
        false,
      ),
    ).toBe('on_hold');
    expect(statusOf(sub({ billingIssueAt: '2026-12-13T00:00:00Z' }), NOW, false)).toBe('grace');
    expect(statusOf(sub({ expiresAt: '2026-12-10T00:00:00Z' }), NOW, false)).toBe('lapsed');
    expect(statusOf(sub({ periodType: 'trial' }), NOW, false)).toBe('trialing');
    expect(statusOf(sub(), NOW, false)).toBe('active');
  });

  test('P-1039: paused only while the record names a resume still ahead', () => {
    expect(pausedOf(sub(), NOW)).toBe(false);
    expect(pausedOf(sub({ autoResumeAt: null }), NOW)).toBe(false);
    expect(pausedOf(sub({ autoResumeAt: '2026-12-20T00:00:00Z' }), NOW)).toBe(true);
    expect(pausedOf(sub({ autoResumeAt: '2026-12-10T00:00:00Z' }), NOW)).toBe(false);
  });

  test('the subscription event each webhook records', () => {
    const trialing = { id: 's', user_id: 'u', plan_code: 'premium' as const, status: 'trialing' };
    const active = { ...trialing, status: 'active' };
    const next = (status: string, rank: number | null = 2) => ({ status, rank });
    expect(eventOf('INITIAL_PURCHASE', undefined, next('trialing'), null)).toBe('trial_started');
    expect(eventOf('INITIAL_PURCHASE', undefined, next('active'), null)).toBe('created');
    expect(eventOf('RENEWAL', trialing, next('active'), 2)).toBe('trial_converted');
    expect(eventOf('RENEWAL', active, next('active'), 2)).toBe('renewed');
    expect(eventOf('PRODUCT_CHANGE', active, next('active', 3), 2)).toBe('upgraded');
    expect(eventOf('PRODUCT_CHANGE', active, next('active', 2), 3)).toBe('downgrade_scheduled');
    expect(eventOf('CANCELLATION', trialing, next('trialing'), 2)).toBe('trial_cancelled');
    expect(eventOf('CANCELLATION', active, next('active'), 2)).toBe('cancel_scheduled');
    expect(eventOf('UNCANCELLATION', active, next('active'), 2)).toBe('uncancelled');
    expect(eventOf('BILLING_ISSUE', active, next('grace'), 2)).toBe('grace_started');
    expect(eventOf('EXPIRATION', active, next('lapsed'), 2)).toBe('lapsed');
    expect(eventOf('REFUND', active, next('refunded'), 2)).toBe('refunded');
    expect(eventOf('SUBSCRIPTION_PAUSED', active, next('paused'), 2)).toBe('paused');
    expect(eventOf('SOMETHING_ELSE', active, next('active'), 2)).toBe('restored');
  });

  test('the money row an event writes, and which statuses keep access (rule 9)', () => {
    expect(
      [
        'created',
        'renewed',
        'trial_converted',
        'upgraded',
        'trial_started',
        'cancel_scheduled',
      ].map(transactionKindOf),
    ).toEqual(['purchase', 'renewal', 'trial_conversion', 'upgrade', null, null]);
    expect([...LIVE_STATUSES].sort()).toEqual(['active', 'grace', 'trialing']);
  });
});
