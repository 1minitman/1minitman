import { describe, expect, test } from 'vitest';
import { needsRenewalCheck, pendingActions, PENDING_CAUSES, UNMATCHED_RENEWAL } from './pending';

// P-1311 (TRX-1085): A19's waiting payments; what each row offers, and which refund needs the
// unmatched-renewal confirmation (P-1301).

describe('pendingActions', () => {
  test('an unmatched renewal: Investigate first, then Refund for a refunder', () => {
    expect(pendingActions({ next_step: 'investigate' }, true)).toEqual(['investigate', 'refund']);
  });

  test('any other row: Refund first, then Investigate', () => {
    expect(pendingActions({ next_step: 'refund' }, true)).toEqual(['refund', 'investigate']);
  });

  test('without billing.refund: Investigate only, whatever the next step', () => {
    expect(pendingActions({ next_step: 'refund' }, false)).toEqual(['investigate']);
    expect(pendingActions({ next_step: 'investigate' }, false)).toEqual(['investigate']);
  });
});

describe('needsRenewalCheck', () => {
  test('only a payment kept as renewal_unmatched', () => {
    expect(needsRenewalCheck(UNMATCHED_RENEWAL)).toBe(true);
    for (const code of [null, undefined, 'subscription_exists', 'badge_unfulfilled', ''])
      expect(needsRenewalCheck(code)).toBe(false);
  });

  test('the causes are the API’s own list', () => {
    expect(PENDING_CAUSES).toContain(UNMATCHED_RENEWAL);
  });
});
