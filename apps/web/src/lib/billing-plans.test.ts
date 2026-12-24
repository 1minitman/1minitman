import { describe, expect, it } from 'vitest';
import { mayAskUpgrade, offerOf, webPriceOf, type PlanRow } from './billing-plans';

const row = (prices: PlanRow['prices']): PlanRow => ({
  code: 'gold',
  name_key: 'plan.gold',
  tagline_key: 'plan.gold.tagline',
  key_perk_keys: [],
  prices,
});

describe('P-0905: the web price', () => {
  it("is Flutterwave's monthly price, not a Flutterwave one-off price; none while the plan has no chargeable web price", () => {
    expect(
      webPriceOf(
        row([
          { provider: 'app_store', amount_usd_cents: 999, interval: 'month' },
          { provider: 'flutterwave', amount_usd_cents: 500, interval: 'none' },
          { provider: 'flutterwave', amount_usd_cents: 975, interval: 'month' },
        ]),
      ),
    ).toBe(975);
    expect(
      webPriceOf(row([{ provider: 'app_store', amount_usd_cents: 999, interval: 'month' }])),
    ).toBeNull();
    expect(webPriceOf(row(null))).toBeNull();
    expect(webPriceOf(row([]))).toBeNull();
    expect(webPriceOf(undefined)).toBeNull();
  });
});

describe('P-0905: what an offer shows', () => {
  it('the Black Badge first, held, the steps left in order, or ready to pay', () => {
    expect(offerOf(undefined, { status: 403, reason: 'entitlement' })).toEqual({
      kind: 'badgeFirst',
    });
    expect(offerOf({ held: true, steps: [], next: null }, null)).toEqual({ kind: 'held' });
    expect(
      offerOf(
        {
          held: false,
          steps: [
            { step: 'international', done: true },
            { step: 'safety_briefing', done: false },
            { step: 'media', done: false },
            { step: 'pay', done: false },
          ],
          next: 'safety_briefing',
        },
        null,
      ),
    ).toEqual({ kind: 'steps', left: ['safety_briefing', 'media'] });
    expect(
      offerOf({ held: false, steps: [{ step: 'pay', done: false }], next: 'pay' }, null),
    ).toEqual({ kind: 'ready' });
    // Still loading, or another refusal: nothing to say yet (the caller shows the problem).
    expect(offerOf(undefined, null)).toBeNull();
    expect(offerOf(undefined, { status: 503, reason: 'dependency_unavailable' })).toBeNull();
  });
});

describe('P-0905 (with P-0919): when the web may ask GET /v1/upgrade', () => {
  it('only with no live plan and the plan not held', () => {
    expect(mayAskUpgrade({ plan: 'free', subscription: null }, 'premium')).toBe(true);
    expect(mayAskUpgrade({ plan: 'free', subscription: null }, 'gold')).toBe(true);
    expect(mayAskUpgrade({ plan: 'premium', subscription: null }, 'premium')).toBe(false);
    expect(mayAskUpgrade({ plan: 'premium', subscription: null }, 'gold')).toBe(true);
    expect(mayAskUpgrade({ plan: 'gold', subscription: null }, 'gold')).toBe(false);
    expect(mayAskUpgrade({ plan: 'free', subscription: {} }, 'gold')).toBe(false);
    expect(mayAskUpgrade(undefined, 'gold')).toBe(false);
  });
});
