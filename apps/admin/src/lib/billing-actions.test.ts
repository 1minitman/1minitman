import { describe, expect, test } from 'vitest';
import {
  downgradeTargets,
  lowerPlans,
  subscriptionActions,
  type AdminPlan,
} from './billing-actions';

// P-0912: what A19 offers mirrors the API's own checks (P-0875's subscriptionActionRefusal).

const plans: AdminPlan[] = [
  { code: 'free', rank: 0, grants_role: null, name_key: 'plan.free', is_active: true },
  { code: 'premium', rank: 1, grants_role: 'premium', name_key: 'plan.premium', is_active: true },
  { code: 'gold', rank: 2, grants_role: 'gold', name_key: 'plan.gold', is_active: true },
];
const now = new Date('2026-12-23T12:00:00Z');
const sub = (over: Partial<Parameters<typeof subscriptionActions>[0]> = {}) => ({
  provider: 'flutterwave' as const,
  status: 'active',
  plan: 'gold' as const,
  cancel_at_period_end: false,
  scheduled_plan: null,
  paused_reason: null,
  current_period_end: '2027-01-10T00:00:00Z',
  ...over,
});

describe('subscriptionActions (P-0912)', () => {
  test('a live gold plan: cancel, pause, downgrade', () => {
    expect(subscriptionActions(sub(), plans, now)).toEqual(['cancel', 'pause', 'change']);
    expect(subscriptionActions(sub({ status: 'grace' }), plans, now)).toEqual([
      'cancel',
      'pause',
      'change',
    ]);
  });

  test('a store-billed plan offers nothing', () => {
    for (const provider of ['app_store', 'google_play', 'stripe', 'crypto'] as const) {
      expect(subscriptionActions(sub({ provider }), plans, now)).toEqual([]);
    }
  });

  test('a cancel scheduled: resume and pause; a downgrade scheduled can still be cancelled', () => {
    expect(subscriptionActions(sub({ cancel_at_period_end: true }), plans, now)).toEqual([
      'resume',
      'pause',
    ]);
    expect(
      subscriptionActions(
        sub({ cancel_at_period_end: true, scheduled_plan: 'premium' }),
        plans,
        now,
      ),
    ).toEqual(['cancel', 'resume', 'pause']);
  });

  test('a period that has ended has nothing to resume', () => {
    expect(
      subscriptionActions(
        sub({
          status: 'cancelled',
          cancel_at_period_end: true,
          current_period_end: '2026-12-01T00:00:00Z',
        }),
        plans,
        now,
      ),
    ).toEqual(['pause']);
  });

  test('Unpause for an admin’s pause only; a suspension’s or the store’s offers nothing', () => {
    expect(
      subscriptionActions(sub({ status: 'paused', paused_reason: 'admin' }), plans, now),
    ).toEqual(['unpause']);
    expect(
      subscriptionActions(sub({ status: 'paused', paused_reason: 'suspension' }), plans, now),
    ).toEqual([]);
    expect(
      subscriptionActions(sub({ status: 'paused', paused_reason: 'store_pause' }), plans, now),
    ).toEqual([]);
  });

  test('premium has no lower paid plan, so no downgrade; nor while plans are loading', () => {
    expect(subscriptionActions(sub({ plan: 'premium' }), plans, now)).toEqual(['cancel', 'pause']);
    expect(subscriptionActions(sub(), undefined, now)).toEqual(['cancel', 'pause']);
  });

  test('lapsed, refunded or revoked: nothing', () => {
    for (const status of ['lapsed', 'refunded', 'revoked', 'trialing', 'on_hold']) {
      expect(subscriptionActions(sub({ status }), plans, now)).toEqual([]);
    }
  });
});

describe('downgradeTargets (P-0912, rule 3)', () => {
  test('lower plans by the API’s rank, nearest first: Gold’s are Premium then Free (review of PR 898)', () => {
    expect(lowerPlans('gold', plans).map((plan) => plan.code)).toEqual(['premium', 'free']);
    // Listed lowest first, the order is still the rank's.
    expect(lowerPlans('gold', [...plans].reverse()).map((plan) => plan.code)).toEqual([
      'premium',
      'free',
    ]);
  });

  test('a plan of the same rank is not lower (review of PR 898)', () => {
    const tied = plans.map((plan) => (plan.code === 'premium' ? { ...plan, rank: 2 } : plan));
    expect(lowerPlans('gold', tied).map((plan) => plan.code)).toEqual(['free']);
    expect(downgradeTargets('gold', tied)).toEqual([]);
  });

  test('the change body’s plans only: Free is lower, but not a plan a change goes to', () => {
    expect(downgradeTargets('gold', plans).map((plan) => plan.code)).toEqual(['premium']);
  });

  test('lower by the API’s rank, active, and a plan the change takes; never free', () => {
    expect(downgradeTargets('gold', plans).map((plan) => plan.code)).toEqual(['premium']);
    expect(downgradeTargets('premium', plans)).toEqual([]);
  });

  test('the order is the API’s rank, not the code', () => {
    const swapped = plans.map((plan) =>
      plan.code === 'gold'
        ? { ...plan, rank: 1 }
        : plan.code === 'premium'
          ? { ...plan, rank: 2 }
          : plan,
    );
    expect(downgradeTargets('premium', swapped).map((plan) => plan.code)).toEqual(['gold']);
    expect(downgradeTargets('gold', swapped)).toEqual([]);
  });

  test('an inactive plan, or an unknown current plan, offers none', () => {
    const inactive = plans.map((plan) =>
      plan.code === 'premium' ? { ...plan, is_active: false } : plan,
    );
    expect(downgradeTargets('gold', inactive)).toEqual([]);
    expect(downgradeTargets('platinum', plans)).toEqual([]);
  });
});
