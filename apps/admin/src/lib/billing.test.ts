import { describe, expect, it } from 'vitest';
import {
  chargedText,
  invoiceQuery,
  invoiceSearch,
  isFiltered,
  isStoreBilled,
  shortId,
  subscriptionQuery,
  subscriptionSearch,
  transactionQuery,
  transactionSearch,
  usd,
  usdWords,
} from './billing';

// A19's ledger (MOD-10-ADM-01, P-0888): the searches keep only what the API reads; money in US
// dollars with two decimals, read aloud in words; the local charge as reference; store billing.

const ID = '0191a2b3-c4d5-7e6f-8a9b-7c0000000001';

describe('the searches and their API queries', () => {
  it('subscriptions: status, provider, environment, member and order; anything else dropped', () => {
    expect(
      subscriptionSearch({
        status: 'grace',
        provider: 'flutterwave',
        environment: 'sandbox',
        user_id: ID,
        oldest: 'true',
        plan: 'gold',
      }),
    ).toEqual({
      status: 'grace',
      provider: 'flutterwave',
      environment: 'sandbox',
      user_id: ID,
      oldest: true,
    });
    expect(subscriptionSearch({ status: 'nope', provider: 'paypal', user_id: 'x' })).toEqual({});
    // P-1203: the flagged-trial filter, either flag or one; nothing else.
    expect(subscriptionSearch({ trial_flag: 'any' })).toEqual({ trial_flag: 'any' });
    expect(subscriptionSearch({ trial_flag: 'identity_unavailable' })).toEqual({
      trial_flag: 'identity_unavailable',
    });
    expect(subscriptionSearch({ trial_flag: 'recorded' })).toEqual({});
    expect(subscriptionQuery({ trial_flag: 'trial_already_used' })).toEqual({
      trial_flag: 'trial_already_used',
      sort: 'created_at:desc',
      limit: 50,
    });
    // P-1305: the review-flag filter, any flag or one; nothing else.
    expect(subscriptionSearch({ review_flag: 'any' })).toEqual({ review_flag: 'any' });
    expect(subscriptionSearch({ review_flag: 'verification_required' })).toEqual({
      review_flag: 'verification_required',
    });
    expect(subscriptionSearch({ review_flag: 'trial_already_used' })).toEqual({});
    expect(subscriptionQuery({ review_flag: 'verification_required' })).toEqual({
      review_flag: 'verification_required',
      sort: 'created_at:desc',
      limit: 50,
    });
    expect(subscriptionQuery({})).toEqual({ sort: 'created_at:desc', limit: 50 });
    expect(subscriptionQuery({ status: 'active', oldest: true }, 'c1')).toEqual({
      status: 'active',
      sort: 'created_at:asc',
      limit: 50,
      cursor: 'c1',
    });
  });

  it('transactions: status, kind, provider, environment, member, subscription and order', () => {
    const search = transactionSearch({
      status: 'requires_action',
      kind: 'upgrade',
      subscription_id: ID,
      environment: 'production',
    });
    expect(search).toEqual({
      status: 'requires_action',
      kind: 'upgrade',
      subscription_id: ID,
      environment: 'production',
    });
    expect(transactionQuery(search)).toEqual({ ...search, sort: 'occurred_at:desc', limit: 50 });
    expect(transactionSearch({ kind: 'gift' })).toEqual({});
    // #872 review: oldest first, and a subscription id that is not one is dropped.
    expect(transactionQuery({ oldest: true })).toEqual({ sort: 'occurred_at:asc', limit: 50 });
    expect(transactionSearch({ subscription_id: 'nope' })).toEqual({});
    expect(transactionSearch({ subscription_id: 'nope' })).not.toHaveProperty('subscription_id');
  });

  it('invoices: member and order; a filter other than the order narrows the list', () => {
    expect(invoiceQuery(invoiceSearch({ oldest: true }))).toEqual({
      sort: 'issued_at:asc',
      limit: 50,
    });
    expect(isFiltered({ oldest: true })).toBe(false);
    expect(isFiltered({ user_id: ID })).toBe(true);
  });
});

describe('money', () => {
  it('US dollars with two decimals; a negative with the minus sign', () => {
    expect([975, 808, 0, 123456, -167].map(usd)).toEqual([
      '$9.75',
      '$8.08',
      '$0.00',
      '$1,234.56',
      '-$1.67',
    ]);
  });

  it('read aloud in words', () => {
    expect(usdWords(975)).toBe('9 dollars 75 cents');
    expect(usdWords(101)).toBe('1 dollar 1 cent');
    expect(usdWords(-167)).toBe('minus 1 dollar 67 cents');
  });

  it('the local charge for reference: grouped, then the code, as the API writes it (P-1373)', () => {
    expect(chargedText(1560000, 'NGN')).toBe('15,600.00 NGN');
    // P-1094 (survey A-3): each currency's own exponent, not a blanket 100.
    expect(chargedText(1200, 'JPY')).toBe('1,200 JPY');
    expect(chargedText(1250, 'KWD')).toBe('1.250 KWD');
    // A code no currency table knows: nothing, as the API's charged_display.
    expect(chargedText(999, 'XXQ')).toBeNull();
    expect(chargedText(null, 'NGN')).toBeNull();
    expect(chargedText(500, null)).toBeNull();
  });
});

describe('who bills, and the short id', () => {
  it('the App Store and Google Play bill their own plans; the web plan is ours', () => {
    expect(['app_store', 'google_play', 'flutterwave', 'stripe'].map(isStoreBilled)).toEqual([
      true,
      true,
      false,
      false,
    ]);
    expect(shortId(ID)).toBe('00000001');
  });
});
