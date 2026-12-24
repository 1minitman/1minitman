import { describe, expect, it } from 'vitest';
import {
  attemptKey,
  badgeStateOf,
  forgetAttempt,
  paying,
  nextReturnState,
  POLL_FOR_MS,
  returnReference,
  type KeyStore,
} from './billing';

// P-0903 (MOD-10-WEB-01a): B9 on the web.

const store = (): KeyStore & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
};

describe('the Black Badge card', () => {
  it('offers Pay only on a draft at its pay step; otherwise a status line', () => {
    const app = (status: string, current_step = 'phone') => ({
      application: { status, current_step },
    });
    expect([
      badgeStateOf(undefined),
      badgeStateOf({ application: null }),
      badgeStateOf(app('draft', 'media')),
      badgeStateOf(app('draft', 'pay')),
      badgeStateOf(app('submitted', 'pay')),
      badgeStateOf(app('in_review', 'pay')),
      badgeStateOf(app('needs_fix', 'photo')),
      badgeStateOf(app('approved', 'pay')),
      badgeStateOf(app('not_approved', 'pay')),
      badgeStateOf(app('withdrawn', 'about')),
    ]).toEqual([
      'steps',
      'steps',
      'steps',
      'due',
      'review',
      'review',
      'fix',
      'verified',
      'closed',
      'closed',
    ]);
  });
});

describe('the pay attempt', () => {
  it('reuses one Idempotency-Key until forgotten, then makes a new one', () => {
    const s = store();
    let n = 0;
    const make = () => `key-${++n}`;
    expect([attemptKey(s, make), attemptKey(s, make)]).toEqual(['key-1', 'key-1']);
    forgetAttempt(s);
    expect(attemptKey(s, make)).toBe('key-2');
    // Without storage (private mode), each attempt is its own.
    expect([attemptKey(undefined, make), attemptKey(undefined, make)]).toEqual(['key-3', 'key-4']);
  });
  it('P-0905: one key per purchase; the tab remembers what it is paying for, and forgetting clears that one', () => {
    const s = store();
    let n = 0;
    const make = () => `key-${++n}`;
    expect(paying(s)).toBe('badge');
    expect(attemptKey(s, make, 'gold')).toBe('key-1');
    expect(paying(s)).toBe('gold');
    expect(attemptKey(s, make, 'premium')).toBe('key-2');
    expect([attemptKey(s, make, 'gold'), paying(s)]).toEqual(['key-1', 'gold']);
    forgetAttempt(s);
    expect(paying(s)).toBe('badge');
    // Gold's key is gone, Premium's stays.
    expect([attemptKey(s, make, 'gold'), attemptKey(s, make, 'premium')]).toEqual([
      'key-3',
      'key-2',
    ]);
  });
});

describe('the return page', () => {
  it('takes our tx_ref from the query, never Flutterwave status', () => {
    expect(returnReference('?status=successful&tx_ref=1mm-abc123&transaction_id=9')).toBe(
      '1mm-abc123',
    );
    expect(returnReference('?status=successful')).toBeNull();
    expect(returnReference('?tx_ref=ab')).toBeNull();
    expect(returnReference(`?tx_ref=${'x'.repeat(81)}`)).toBeNull();
  });

  it('confirms until the payment is decided, then says so; slow after a minute; 404 is not found', () => {
    const start = { kind: 'confirming', since: 0 } as const;
    const pending = { httpStatus: 200, status: 'pending' as const };
    expect(nextReturnState(start, pending, 10_000)).toEqual(start);
    expect(nextReturnState(start, pending, POLL_FOR_MS)).toEqual({ kind: 'slow' });
    expect(nextReturnState({ kind: 'slow' }, pending, 5)).toEqual({ kind: 'confirming', since: 5 });
    expect(nextReturnState(start, { httpStatus: 200, status: 'succeeded' }, 1)).toEqual({
      kind: 'paid',
    });
    expect(nextReturnState(start, { httpStatus: 200, status: 'failed' }, 1)).toEqual({
      kind: 'declined',
    });
    expect(nextReturnState(start, { httpStatus: 404, status: null }, 1)).toEqual({
      kind: 'notFound',
    });
    expect(nextReturnState(start, { httpStatus: 0, status: null }, 1)).toEqual({ kind: 'error' });
  });
});
