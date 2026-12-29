import { describe, expect, it } from 'vitest';
import {
  currentPrice,
  emptyPriceDraft,
  startingTrialDays,
  isLower,
  isOpen,
  hasTrial,
  isTbd,
  planName,
  PRICE_PROVIDERS,
  priceBody,
  priceErrors,
  planOfProduct,
  pricesSearch,
  productName,
  productOptions,
  providerOptions,
  TRIAL_DAYS,
  trialDaysOf,
  type AdminPrice,
  type PriceDraft,
} from './plans';

// P-1209 (MOD-10-ADM-03): A21's pure rules: pickers from the listed versions, the amount in whole
// cents, the trial for Premium only, the "Not set" and lower-amount warnings, and a body that
// never carries a store product id.

const price = (over: Partial<AdminPrice> = {}): AdminPrice => ({
  id: '0191a2b3-c4d5-7e6f-8a9b-900000000001',
  pending_approval_id: null,
  product: 'premium_monthly',
  plan: 'premium',
  version: 1,
  provider: 'app_store',
  provider_product_id: 'com.example.premium',
  amount_usd_cents: 250,
  interval: 'month',
  trial_days: 3,
  valid_from: '2026-11-01T00:00:00.000Z',
  valid_to: null,
  is_active: true,
  ...over,
});

const PRICES: AdminPrice[] = [
  price(),
  price({ id: 'b', provider: 'flutterwave', provider_product_id: 'TBD:premium_monthly:flw' }),
  price({
    id: 'c',
    product: 'gold_monthly',
    plan: 'gold',
    provider: 'google_play',
    amount_usd_cents: 975,
  }),
  price({ id: 'f', product: 'black_badge', plan: null, amount_usd_cents: 100, trial_days: 0 }),
  price({
    id: 'd',
    version: 2,
    amount_usd_cents: 300,
    valid_from: '2026-12-01T00:00:00.000Z',
  }),
  price({ id: 'e', version: 3, valid_to: '2026-12-02T00:00:00.000Z', is_active: false }),
];

const draft = (over: Partial<PriceDraft> = {}): PriceDraft => ({
  ...emptyPriceDraft(),
  product: 'premium_monthly',
  provider: 'app_store',
  amount: '2.75',
  trialDays: '3',
  reason: 'Owner set the new price',
  ...over,
});

describe('A21 plans and prices (P-1209)', () => {
  it('reads the history toggle from the URL, nothing else', () => {
    expect(pricesSearch({})).toEqual({});
    expect(pricesSearch({ history: true })).toEqual({ history: true });
    expect(pricesSearch({ history: 'true' })).toEqual({ history: true });
    expect(pricesSearch({ history: 'yes', other: 1 })).toEqual({});
  });

  it('names a plan and a product from the catalogue, or shows the key', () => {
    expect(planName({ name_key: 'plan.premium' })).toBe('Premium');
    expect(planName({ name_key: 'plan.unknown_one' })).toBe('plan.unknown_one');
    expect(productName('gold_monthly')).toBe('Gold · monthly');
    expect(productName('something_new')).toBe('something_new');
  });

  it('flags a TBD store id and an open version', () => {
    expect(isTbd('TBD:premium_monthly:app_store')).toBe(true);
    expect(isTbd('com.example.premium')).toBe(false);
    expect(isTbd('tbd:lower')).toBe(false);
    expect(isOpen(price())).toBe(true);
    expect(isOpen(price({ valid_to: '2026-12-02T00:00:00.000Z' }))).toBe(false);
  });

  it('takes the plan of a product from the API, and a trial for Premium only (rule 12)', () => {
    expect(planOfProduct(PRICES, 'premium_monthly')).toBe('premium');
    expect(planOfProduct(PRICES, 'gold_monthly')).toBe('gold');
    expect(planOfProduct(PRICES, 'black_badge')).toBeNull();
    expect(planOfProduct(PRICES, '')).toBeNull();
    expect(hasTrial(PRICES, 'premium_monthly')).toBe(true);
    expect(hasTrial(PRICES, 'gold_monthly')).toBe(false);
    expect(hasTrial(PRICES, 'black_badge')).toBe(false);
    expect(hasTrial(PRICES, 'unknown')).toBe(false);
    // The plan, not the code's wording: a premium-named product of another plan has no trial.
    expect(hasTrial([price({ product: 'premium_yearly', plan: 'gold' })], 'premium_yearly')).toBe(
      false,
    );
  });

  it('builds the pickers from the listed versions, providers in the body order', () => {
    expect(PRICE_PROVIDERS).toEqual(['app_store', 'google_play', 'flutterwave']);
    expect(productOptions(PRICES)).toEqual(['premium_monthly', 'gold_monthly', 'black_badge']);
    expect(providerOptions(PRICES, 'premium_monthly')).toEqual(['app_store', 'flutterwave']);
    expect(providerOptions(PRICES, 'gold_monthly')).toEqual(['google_play']);
    expect(providerOptions(PRICES, 'none')).toEqual([]);
  });

  it('finds the current version: the open one with the highest number', () => {
    expect(currentPrice(PRICES, 'premium_monthly', 'app_store')?.id).toBe('d');
    expect(currentPrice(PRICES, 'gold_monthly', 'app_store')).toBeUndefined();
  });

  it('a new version starts from the current trial days, never silently 0 (P-1209 review)', () => {
    const current = { ...currentPrice(PRICES, 'premium_monthly', 'app_store')!, trial_days: 7 };
    expect(startingTrialDays(current)).toBe('7');
    // An amount-only change sends the current trial back unchanged.
    const sent = priceBody(draft({ trialDays: startingTrialDays(current) }), true);
    expect(sent.trial_days).toBe(7);
    expect(startingTrialDays(undefined)).toBe('0');
  });

  it('warns on a lower amount only when both are known', () => {
    const current = price({ amount_usd_cents: 300 });
    expect(isLower(299, current)).toBe(true);
    expect(isLower(300, current)).toBe(false);
    expect(isLower(301, current)).toBe(false);
    expect(isLower(undefined, current)).toBe(false);
    expect(isLower(100, undefined)).toBe(false);
  });

  it('takes a whole number of trial days within the body bounds', () => {
    expect(TRIAL_DAYS).toEqual({ min: 0, max: 30 });
    expect(trialDaysOf('0')).toBe(0);
    expect(trialDaysOf(' 30 ')).toBe(30);
    expect(trialDaysOf('31')).toBeUndefined();
    expect(trialDaysOf('-1')).toBeUndefined();
    expect(trialDaysOf('2.5')).toBeUndefined();
    expect(trialDaysOf('')).toBeUndefined();
  });

  it('lists every error in the form order', () => {
    expect(priceErrors(draft(), true)).toEqual([]);
    expect(
      priceErrors({ ...emptyPriceDraft(), product: 'premium_monthly', trialDays: '45' }, true).map(
        (error) => error.field,
      ),
    ).toEqual(['provider', 'amount', 'trial_days', 'reason']);
    expect(priceErrors(emptyPriceDraft(), false).map((error) => error.field)).toEqual([
      'product',
      'provider',
      'amount',
      'reason',
    ]);
  });

  it('refuses an amount that is not a positive whole number of cents', () => {
    const amountError = (amount: string) =>
      priceErrors(draft({ amount }), true).some((error) => error.field === 'amount');
    expect(amountError('0')).toBe(true);
    expect(amountError('0.00')).toBe(true);
    expect(amountError('1.234')).toBe(true);
    expect(amountError('-2')).toBe(true);
    expect(amountError('abc')).toBe(true);
    expect(amountError('')).toBe(true);
    expect(amountError('0.01')).toBe(false);
    expect(amountError('$9.75')).toBe(false);
    expect(amountError('12')).toBe(false);
  });

  it('ignores the trial field for a product that has none', () => {
    expect(priceErrors(draft({ product: 'gold_monthly', trialDays: 'x' }), false)).toEqual([]);
  });

  it('sends whole cents, the trial for Premium only, the approver when named, no store id', () => {
    expect(priceBody(draft(), true)).toEqual({
      product: 'premium_monthly',
      provider: 'app_store',
      amount_usd_cents: 275,
      trial_days: 3,
      reason: 'Owner set the new price',
    });
    const gold = priceBody(
      draft({
        product: 'gold_monthly',
        provider: 'google_play',
        amount: '9.5',
        trialDays: '7',
        approverId: '0191a2b3-c4d5-7e6f-8a9b-8a0000000077',
        reason: '  Owner set the new price  ',
      }),
      hasTrial(PRICES, 'gold_monthly'),
    );
    expect(gold).toEqual({
      product: 'gold_monthly',
      provider: 'google_play',
      amount_usd_cents: 950,
      trial_days: 0,
      reason: 'Owner set the new price',
      approver_id: '0191a2b3-c4d5-7e6f-8a9b-8a0000000077',
    });
    expect('provider_product_id' in gold).toBe(false);
  });
});
