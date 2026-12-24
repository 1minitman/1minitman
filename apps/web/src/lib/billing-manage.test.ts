import { describe, expect, it } from 'vitest';
import type { BillingSummary } from './billing-account';
import {
  cancelApplied,
  cancelBody,
  CANCEL_REASONS,
  downgradeDateOf,
  manageOf,
  manageRefusalKey,
} from './billing-manage';

const live = (
  over: Partial<NonNullable<BillingSummary['subscription']>> = {},
  banner: BillingSummary['banner'] = 'active',
): BillingSummary => ({
  plan: (over.plan ?? 'premium') as BillingSummary['plan'],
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

describe('P-0907: what the web may do with the live plan', () => {
  it('nothing without a live plan or for a store plan', () => {
    expect([
      manageOf(undefined),
      manageOf({ ...live(), subscription: null }),
      manageOf(live({ billed_via: 'app_store' })),
      manageOf(live({ billed_via: 'google_play' })),
    ]).toEqual([null, null, null, null]);
  });

  it('Premium: cancel (its lower plan is Free, the cancel itself); Gold: also switch to Premium', () => {
    expect(manageOf(live())).toEqual({ cancel: true, lowerPlan: null, retryCard: false });
    expect(manageOf(live({ plan: 'gold' }))).toEqual({
      cancel: true,
      lowerPlan: 'premium',
      retryCard: false,
    });
  });

  it('in grace or on hold: retry with a card, and no switch', () => {
    expect([
      manageOf(live({ plan: 'gold' }, 'grace')),
      manageOf(live({ plan: 'gold' }, 'on_hold')),
      manageOf(live({ plan: 'gold', grace_ends_at: '2027-01-12T12:00:00.000Z' })),
    ]).toEqual(Array(3).fill({ cancel: true, lowerPlan: null, retryCard: true }));
  });

  it('already ending: no cancel and no switch; already switching: no second switch', () => {
    expect([
      manageOf(live({ plan: 'gold' }, 'cancelled_ends_soon')),
      manageOf(live({ plan: 'gold', scheduled_plan: 'premium' }, 'switching_down')),
    ]).toEqual([
      { cancel: false, lowerPlan: null, retryCard: false },
      { cancel: true, lowerPlan: null, retryCard: false },
    ]);
  });
});

describe('P-0907: the cancel', () => {
  it('sends the reasons chosen once each in the spec’s order, or none', () => {
    expect([cancelBody(['few', 'cost', 'few']), cancelBody([])]).toEqual([
      { reasons: ['cost', 'few'] },
      { reasons: [] },
    ]);
    expect(CANCEL_REASONS).toEqual(['cost', 'met', 'few', 'break', 'unsafe', 'other']);
  });

  it('is applied once BL1’s banner says so', () => {
    expect([cancelApplied(live({}, 'cancelled_ends_soon')), cancelApplied(live())]).toEqual([
      true,
      false,
    ]);
  });
});

describe('P-0907: the downgrade preview and the refusals', () => {
  it('the date Premium starts, only for a downgrade', () => {
    expect([
      downgradeDateOf({ kind: 'downgrade', effective_at: '2027-01-10T12:00:00.000Z' }),
      downgradeDateOf({ kind: 'upgrade', effective_at: null }),
      downgradeDateOf(undefined),
    ]).toEqual(['2027-01-10T12:00:00.000Z', null, null]);
  });

  it('each refusal its own line; anything else the shared wording', () => {
    expect(
      [
        'payment_declined',
        'subscription_ending',
        'store_billed',
        'not_in_grace',
        'dependency_unavailable',
        'not_found',
      ].map(manageRefusalKey),
    ).toEqual([
      'web.billing.manage.declined',
      'web.billing.manage.ending',
      'web.billing.manage.storeBilled',
      'web.billing.manage.notInGrace',
      'web.billing.manage.unavailable',
      null,
    ]);
  });
});
