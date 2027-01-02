import { nextPlanUpsell, planUpsell, upsellTarget } from './upsell';

// P-1436: where an upsell leads.
describe('upsellTarget', () => {
  test('D15, with or without a plan, opens the plans screen', () => {
    expect(upsellTarget('D15')).toEqual({ href: '/upgrade/plans', plan: null });
    expect(upsellTarget('D15?plan=premium')).toEqual({
      href: '/upgrade/plans?plan=premium',
      plan: 'premium',
    });
    expect(upsellTarget('D15?plan=gold')).toEqual({
      href: '/upgrade/plans?plan=gold',
      plan: 'gold',
    });
  });

  test('B0 leads nowhere until its screen exists', () => {
    expect(upsellTarget('B0')).toBeNull();
  });

  test('an unknown or future value, or none, leads nowhere', () => {
    for (const value of [
      'D16',
      'D15?plan=diamond',
      'BL3-Compare',
      'd15',
      'D15?plan=gold&x=1',
      '',
      null,
      undefined,
    ]) {
      expect(upsellTarget(value)).toBeNull();
    }
  });

  test('a lock the app checks itself names the plan that holds it', () => {
    expect(upsellTarget(planUpsell('gold'))?.href).toBe('/upgrade/plans?plan=gold');
  });
});

describe('nextPlanUpsell', () => {
  test('Free verified to Premium, unverified to B0, Premium to Gold, Gold to nothing', () => {
    expect(nextPlanUpsell({ plan: 'free', is_verified: true })).toBe('D15?plan=premium');
    expect(nextPlanUpsell({ plan: 'free', is_verified: false })).toBe('B0');
    expect(nextPlanUpsell({ plan: 'premium', is_verified: true })).toBe('D15?plan=gold');
    expect(nextPlanUpsell({ plan: 'gold', is_verified: true })).toBeNull();
  });
});
