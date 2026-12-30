import { describe, expect, test } from 'bun:test';
import { bannerOf, billedViaOf, type LiveSubscription } from './banner';

// BL1's banner order (GAP-MOD10-34) and rule 8's billedVia.
const sub = (over: Partial<LiveSubscription> = {}): LiveSubscription => ({
  status: 'active',
  cancelAtPeriodEnd: false,
  scheduledPlan: null,
  plan: 'gold',
  ...over,
});

describe('BL1 banner', () => {
  test('none without a live subscription; active otherwise', () => {
    expect(bannerOf(null)).toBe('none');
    expect(bannerOf(sub())).toBe('active');
  });

  test('each state on its own', () => {
    expect(bannerOf(sub({ status: 'on_hold' }))).toBe('on_hold');
    expect(bannerOf(sub({ status: 'paused' }))).toBe('on_hold');
    expect(bannerOf(sub({ status: 'grace' }))).toBe('grace');
    expect(bannerOf(sub({ status: 'trialing' }))).toBe('trial');
    expect(bannerOf(sub({ status: 'cancelled' }))).toBe('cancelled_ends_soon');
    expect(bannerOf(sub({ cancelAtPeriodEnd: true }))).toBe('cancelled_ends_soon');
    expect(bannerOf(sub({ scheduledPlan: 'premium' }))).toBe('switching_down');
  });

  test('the order when several apply: on hold, grace, trial, cancelled, switching, ending', () => {
    const all = { cancelAtPeriodEnd: true, scheduledPlan: 'free' as const };
    expect(bannerOf(sub({ ...all, status: 'on_hold' }))).toBe('on_hold');
    expect(bannerOf(sub({ ...all, status: 'grace' }))).toBe('grace');
    expect(bannerOf(sub({ ...all, status: 'trialing' }))).toBe('trial');
    expect(bannerOf(sub({ ...all, status: 'cancelled' }))).toBe('cancelled_ends_soon');
    // P-1285: a lower plan scheduled wins over the end flag a web downgrade also sets.
    expect(bannerOf(sub({ ...all, status: 'active' }))).toBe('switching_down');
    expect(bannerOf(sub({ scheduledPlan: 'free', status: 'active' }))).toBe('switching_down');
  });

  test('P-1285: a web downgrade as billing.sync stores it (still active, ending, Premium scheduled) is switching down; a cancel is not', () => {
    expect(bannerOf(sub({ plan: 'gold', cancelAtPeriodEnd: true, scheduledPlan: 'premium' }))).toBe(
      'switching_down',
    );
    expect(bannerOf(sub({ status: 'cancelled', cancelAtPeriodEnd: true }))).toBe(
      'cancelled_ends_soon',
    );
    expect(bannerOf(sub({ cancelAtPeriodEnd: true }))).toBe('cancelled_ends_soon');
    // An ending plan with the same or a higher plan scheduled still reads as ending.
    expect(bannerOf(sub({ plan: 'premium', cancelAtPeriodEnd: true, scheduledPlan: 'gold' }))).toBe(
      'cancelled_ends_soon',
    );
  });

  test('a scheduled upgrade or the same plan is not switching down', () => {
    expect(bannerOf(sub({ plan: 'premium', scheduledPlan: 'gold' }))).toBe('active');
    expect(bannerOf(sub({ plan: 'gold', scheduledPlan: 'gold' }))).toBe('active');
  });
});

describe('rule 8: billedVia', () => {
  test('the three providers pass through; legacy stripe is refused', () => {
    expect(['app_store', 'google_play', 'flutterwave'].map(billedViaOf)).toEqual([
      'app_store',
      'google_play',
      'flutterwave',
    ]);
    expect(() => billedViaOf('stripe')).toThrow('unexpected billing provider stripe');
  });
});
