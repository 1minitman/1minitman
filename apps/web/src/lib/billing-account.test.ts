import { describe, expect, test } from 'vitest';
import {
  bannerLineOf,
  cardLineOf,
  charged,
  dayOf,
  isHttpsUrl,
  isStoreBilled,
  usd,
  type BillingSummary,
} from './billing-account';
import { ApiError, retryUnlessRefused } from './problem';

const SUBSCRIPTION = {
  plan: 'premium' as const,
  billed_via: 'flutterwave' as const,
  current_period_end: '2027-01-23T12:00:00.000Z',
  grace_ends_at: null,
  trial_end: null,
  scheduled_plan: null,
  scheduled_change_at: null,
};
const billing = (over: Partial<BillingSummary> = {}): BillingSummary => ({
  plan: 'premium',
  banner: 'active',
  subscription: SUBSCRIPTION,
  payment_method: null,
  trial: null,
  store_manage_url: null,
  ...over,
});
const name = (plan: string) => `<${plan}>`;

describe('BL1 (P-0904)', () => {
  test('each banner names its own date; none shows nothing', () => {
    expect(bannerLineOf(billing(), name, 'UTC')).toEqual({
      key: 'web.billing.banner.active',
      tone: 'success',
      values: { date: '23 Jan 2027' },
    });
    expect(bannerLineOf(billing({ banner: 'cancelled_ends_soon' }), name, 'UTC')?.values).toEqual({
      date: '23 Jan 2027',
    });
    const grace = billing({
      banner: 'grace',
      subscription: { ...SUBSCRIPTION, grace_ends_at: '2027-01-30T12:00:00.000Z' },
    });
    expect(bannerLineOf(grace, name, 'UTC')).toMatchObject({
      key: 'web.billing.banner.grace',
      tone: 'warning',
      values: { date: '30 Jan 2027' },
    });
    const trial = billing({
      banner: 'trial',
      subscription: { ...SUBSCRIPTION, trial_end: '2026-12-26T12:00:00.000Z' },
    });
    expect(bannerLineOf(trial, name, 'UTC')?.values).toEqual({ date: '26 Dec 2026' });
    // The trial's own end when the subscription has none.
    expect(
      bannerLineOf(
        billing({
          banner: 'trial',
          subscription: null,
          trial: { ends_at: '2026-12-27T12:00:00Z' },
        }),
        name,
        'UTC',
      )?.values,
    ).toEqual({ date: '27 Dec 2026' });
    const down = billing({
      banner: 'switching_down',
      subscription: {
        ...SUBSCRIPTION,
        scheduled_plan: 'free',
        scheduled_change_at: '2027-01-20T12:00:00.000Z',
      },
    });
    expect(bannerLineOf(down, name, 'UTC')?.values).toEqual({
      plan: '<free>',
      date: '20 Jan 2027',
    });
    expect(bannerLineOf(billing({ banner: 'on_hold' }), name)).toMatchObject({
      key: 'web.billing.banner.onHold',
      tone: 'warning',
    });
    expect(bannerLineOf(billing({ banner: 'none', subscription: null }), name)).toBeNull();
  });

  test('the card line: brand, last four and a two-digit expiry; none without the last four', () => {
    expect(cardLineOf({ brand: 'visa', last4: '4242', exp_month: 8, exp_year: 2028 })).toEqual({
      brand: 'Visa',
      last4: '4242',
      expiry: '08/28',
    });
    expect(cardLineOf({ brand: null, last4: '0005', exp_month: null, exp_year: null })).toEqual({
      brand: '',
      last4: '0005',
      expiry: null,
    });
    expect(cardLineOf({ brand: 'visa', last4: null, exp_month: 8, exp_year: 2028 })).toBeNull();
    expect(cardLineOf(null)).toBeNull();
  });

  test('a store-billed plan is changed in the store; a web one and no plan are not', () => {
    expect(
      isStoreBilled(billing({ subscription: { ...SUBSCRIPTION, billed_via: 'app_store' } })),
    ).toBe(true);
    expect(isStoreBilled(billing())).toBe(false);
    expect(isStoreBilled(billing({ subscription: null }))).toBe(false);
  });
});

describe('BL2 (P-0904)', () => {
  test('USD with two decimals', () => {
    expect(usd(250)).toBe('$2.50');
    expect(usd(97_500)).toBe('$975.00');
    expect(usd(-250)).toBe('-$2.50');
  });

  test('the charged amount in its own currency and decimals; nothing for USD or none', () => {
    // Intl keeps the code with its amount by a no-break space.
    expect(charged(375_000, 'NGN')?.replace(/\u00a0/g, ' ')).toBe('NGN 3,750.00');
    expect(charged(500, 'jpy')?.replace(/\u00a0/g, ' ')).toBe('JPY 500');
    expect(charged(250, 'USD')).toBeNull();
    expect(charged(null, 'NGN')).toBeNull();
    expect(charged(100, null)).toBeNull();
    expect(charged(100, 'not a currency')).toBeNull();
  });

  test('dates as the web app writes them', () => {
    expect(dayOf('2026-12-23T23:30:00.000Z', 'UTC')).toBe('23 Dec 2026');
    expect(dayOf('2026-12-23T23:30:00.000Z', 'Africa/Lagos')).toBe('24 Dec 2026');
  });
});

describe('links that leave the app (review of pull request 874)', () => {
  test('only https', () => {
    expect(isHttpsUrl('https://checkout.example.test/pay/1')).toBe(true);
    expect(isHttpsUrl('http://checkout.example.test/pay/1')).toBe(false);
    expect(isHttpsUrl('javascript:alert(1)')).toBe(false);
    expect(isHttpsUrl('/billing/return')).toBe(false);
    expect(isHttpsUrl('')).toBe(false);
    expect(isHttpsUrl(null)).toBe(false);
  });
});

describe('reads retry only when no answer came (P-0904)', () => {
  test('no connection and server failures retry twice; refusals never', () => {
    const failed = (status: number) => new ApiError({ status, reason: 'x' });
    expect(retryUnlessRefused(0, failed(0))).toBe(true);
    expect(retryUnlessRefused(1, failed(503))).toBe(true);
    expect(retryUnlessRefused(2, failed(503))).toBe(false);
    expect(retryUnlessRefused(0, failed(403))).toBe(false);
    expect(retryUnlessRefused(0, failed(409))).toBe(false);
    expect(retryUnlessRefused(0, failed(499))).toBe(false);
    expect(retryUnlessRefused(0, failed(500))).toBe(true);
  });
});
