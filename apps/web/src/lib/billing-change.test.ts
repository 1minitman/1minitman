import { describe, expect, it } from 'vitest';
import type { BillingSummary } from './billing-account';
import { changeRefusalKey, equationOf, mayMoveUp, type ProrationPreview } from './billing-change';

const live = (
  over: Partial<NonNullable<BillingSummary['subscription']>> = {},
  banner: BillingSummary['banner'] = 'active',
): BillingSummary => ({
  plan: 'premium',
  banner,
  subscription: {
    plan: 'premium',
    billed_via: 'flutterwave',
    current_period_end: '2027-01-10T12:00:00.000Z',
    grace_ends_at: null,
    trial_end: null,
    scheduled_plan: null,
    scheduled_change_at: null,
    ...over,
  },
  payment_method: null,
  trial: null,
  store_manage_url: null,
});

const preview = (over: Partial<ProrationPreview> = {}): ProrationPreview => ({
  plan: 'gold',
  current_plan: 'premium',
  kind: 'upgrade',
  current_price_usd_cents: 250,
  new_price_usd_cents: 975,
  credit_usd_cents: 167,
  due_usd_cents: 808,
  as_of: '2026-12-24T12:00:00.000Z',
  next_renewal_at: '2027-01-24T12:00:00.000Z',
  effective_at: null,
  ...over,
});

describe('P-0906: who may move up to Gold on the web', () => {
  it('a live web Premium plan, not ending, switching or failing', () => {
    expect(mayMoveUp(live())).toBe(true);
  });

  it('not a store plan, a Gold plan, no plan, or a plan set to change, end or in grace', () => {
    expect([
      mayMoveUp(undefined),
      mayMoveUp({ ...live(), subscription: null }),
      mayMoveUp(live({ billed_via: 'app_store' })),
      mayMoveUp(live({ billed_via: 'google_play' })),
      mayMoveUp(live({ plan: 'gold' })),
      mayMoveUp(live({ scheduled_plan: 'free' })),
      mayMoveUp(live({ grace_ends_at: '2027-01-12T12:00:00.000Z' })),
      mayMoveUp(live({}, 'on_hold')),
      mayMoveUp(live({}, 'grace')),
      mayMoveUp(live({}, 'cancelled_ends_soon')),
      mayMoveUp(live({}, 'switching_down')),
    ]).toEqual(Array(11).fill(false));
  });
});

describe('P-0906: GD5’s equation', () => {
  it('$9.75 − $1.67 = $8.08 due today, with the current price and the renewal if paid now', () => {
    expect(equationOf(preview())).toEqual({
      price: 975,
      credit: 167,
      due: 808,
      current: 250,
      renewsAt: '2027-01-24T12:00:00.000Z',
    });
  });

  it('none for a downgrade, a missing amount, or no preview', () => {
    expect([
      equationOf(preview({ kind: 'downgrade', due_usd_cents: 0, credit_usd_cents: null })),
      equationOf(preview({ new_price_usd_cents: null })),
      equationOf(preview({ credit_usd_cents: null })),
      equationOf(preview({ due_usd_cents: null })),
      equationOf(undefined),
    ]).toEqual([null, null, null, null, null]);
  });
});

describe('P-0906: the refusals of the preview and the change', () => {
  it('each has its own line; anything else uses the shared wording', () => {
    expect(
      [
        'payment_declined',
        'subscription_ending',
        'store_billed',
        'dependency_unavailable',
        'not_found',
      ].map(changeRefusalKey),
    ).toEqual([
      'web.billing.change.declined',
      'web.billing.change.ending',
      'web.billing.change.storeBilled',
      'web.billing.change.unavailable',
      null,
    ]);
  });
});
