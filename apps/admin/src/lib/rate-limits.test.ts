import { AdminRateLimitPatchSchema } from '@1minitman/contracts';
import { describe, expect, test } from 'vitest';
import {
  algorithmLabel,
  draftValues,
  durationText,
  ifDownText,
  limitText,
  lockoutText,
  rateLimitBody,
  rateLimitChanges,
  rateLimitDraft,
  rateLimitErrors,
  requestChangeText,
  scopeLabel,
  secondsHint,
  type RateLimit,
} from './rate-limits';

const row = (change: Partial<RateLimit> = {}): RateLimit => ({
  key: 'otp.verify.sms',
  scope: 'phone',
  max_requests: 3,
  window_seconds: 600,
  lockout_seconds: 1800,
  algorithm: 'sliding_window',
  applies_to: 'POST /v1/verification/phone/confirm',
  is_active: true,
  fail_closed: false,
  description: 'Wrong SMS codes',
  approval_id: null,
  updated_by: null,
  updated_at: '2026-11-18T15:00:00.000Z',
  ...change,
});
const REASON = 'Wrong-code tries followed the sends.';

describe('labels', () => {
  test('every scope and method has words', () => {
    expect(scopeLabel('account_ip')).toBe('Account + IP');
    expect(scopeLabel('phone')).toBe('Phone number');
    expect(scopeLabel('country')).toBe('Destination country');
    expect(scopeLabel('global')).toBe('Everyone (one shared count)');
    expect(algorithmLabel('sliding_window')).toBe('Sliding window');
    expect(algorithmLabel('token_bucket')).toBe('Token bucket');
  });
  test('what happens when the limiter is down (P-1056)', () => {
    expect(ifDownText(true)).toBe('Refuse requests');
    expect(ifDownText(false)).toBe('Let requests through');
  });
});

describe('limitText and durationText (GAP-MOD02-66)', () => {
  test('one whole unit reads "a" or "an"', () => {
    expect(limitText(4, 3_600)).toBe('4 an hour');
    expect(limitText(120, 60)).toBe('120 a minute');
    expect(limitText(1_000, 86_400)).toBe('1,000 a day');
  });
  test('more than one unit, or seconds, reads "per"', () => {
    expect(limitText(3, 600)).toBe('3 per 10 min');
    expect(limitText(5, 7_200)).toBe('5 per 2 h');
    expect(limitText(9, 172_800)).toBe('9 per 2 d');
    expect(limitText(2, 45)).toBe('2 per 45 s');
    expect(limitText(1, 1)).toBe('1 per 1 s');
  });
  test('durations and lockouts', () => {
    expect(durationText(1_800)).toBe('30 min');
    expect(durationText(90)).toBe('90 s');
    expect(lockoutText(null)).toBe('None');
    expect(lockoutText(900)).toBe('15 min');
  });
});

describe('the editor', () => {
  test('starts from the row; an empty lockout is none', () => {
    expect(rateLimitDraft(row())).toEqual({
      max_requests: '3',
      window_seconds: '600',
      lockout_seconds: '1800',
      fail_closed: false,
      reason: '',
    });
    expect(rateLimitDraft(row({ fail_closed: true })).fail_closed).toBe(true);
    expect(rateLimitDraft(row({ lockout_seconds: null })).lockout_seconds).toBe('');
  });

  test('reads whole numbers within the contract only', () => {
    const draft = rateLimitDraft(row());
    expect(draftValues({ ...draft, max_requests: ' 7 ' }).max_requests).toBe(7);
    for (const bad of ['0', '-1', '2.5', 'abc', '', '1000001']) {
      expect(draftValues({ ...draft, max_requests: bad }).max_requests).toBeNull();
    }
    expect(draftValues({ ...draft, window_seconds: '31536000' }).window_seconds).toBe(31_536_000);
    expect(draftValues({ ...draft, window_seconds: '31536001' }).window_seconds).toBeNull();
    expect(draftValues({ ...draft, lockout_seconds: '' }).lockout_seconds).toBeNull();
  });

  test('sends only what changed, with the reason', () => {
    const draft = { ...rateLimitDraft(row()), window_seconds: '900', reason: ` ${REASON} ` };
    const body = rateLimitBody(row(), draft);
    expect(body).toEqual({ window_seconds: 900, reason: REASON });
    expect(AdminRateLimitPatchSchema.safeParse(body).success).toBe(true);
    expect(rateLimitChanges(row(), { ...draft, lockout_seconds: '' })).toEqual({
      window_seconds: 900,
      lockout_seconds: null,
    });
    expect(rateLimitChanges(row(), rateLimitDraft(row()))).toEqual({});
    const none = row({ lockout_seconds: null });
    expect(rateLimitChanges(none, rateLimitDraft(none))).toEqual({});
    expect(rateLimitChanges(none, rateLimitDraft(row()))).toEqual({ lockout_seconds: 1_800 });
  });

  test('sends fail_closed only when it changed (P-1056)', () => {
    const draft = { ...rateLimitDraft(row()), fail_closed: true, reason: REASON };
    const body = rateLimitBody(row(), draft);
    expect(body).toEqual({ fail_closed: true, reason: REASON });
    expect(AdminRateLimitPatchSchema.safeParse(body).success).toBe(true);
    const closed = row({ fail_closed: true });
    expect(rateLimitChanges(closed, rateLimitDraft(closed))).toEqual({});
    expect(rateLimitChanges(closed, { ...rateLimitDraft(closed), fail_closed: false })).toEqual({
      fail_closed: false,
    });
    expect(rateLimitErrors(row(), draft)).toEqual([]);
  });

  test('refuses bad numbers, a short reason and no change', () => {
    const draft = rateLimitDraft(row());
    const fields = (change: Partial<typeof draft>) =>
      rateLimitErrors(row(), { ...draft, ...change }).map((error) => error.field);
    expect(fields({ max_requests: '0', reason: REASON })).toEqual(['max_requests']);
    expect(fields({ window_seconds: 'x', reason: REASON })).toEqual(['window_seconds']);
    expect(fields({ lockout_seconds: '-5', reason: REASON })).toEqual(['lockout_seconds']);
    expect(fields({ max_requests: '4', reason: 'shrt' })).toEqual(['reason']);
    const unchanged = rateLimitErrors(row(), { ...draft, reason: REASON });
    expect(unchanged).toEqual([
      { field: 'max_requests', message: 'admin.rate_limits.error_unchanged' },
    ]);
    expect(fields({ max_requests: '4', reason: REASON })).toEqual([]);
    expect(fields({ lockout_seconds: '', reason: REASON })).toEqual([]);
  });

  test('hints say the new value and the old one', () => {
    expect(secondsHint('900', 600)).toBe('15 min (now 10 min)');
    expect(secondsHint('1800', 1_800)).toBe('30 min, unchanged');
    expect(secondsHint('', null)).toBe('None, unchanged');
    expect(secondsHint('', 1_800)).toBe('None (now 30 min)');
    expect(secondsHint('abc', 600)).toBe('');
  });
});

describe('requestChangeText', () => {
  test("words a request's change, the rest from the row", () => {
    expect(
      requestChangeText(row(), {
        before: { window_seconds: 600 },
        after: { window_seconds: 900 },
      }),
    ).toBe('3 per 10 min to 3 per 15 min');
    expect(
      requestChangeText(row(), {
        before: { lockout_seconds: 1_800 },
        after: { lockout_seconds: null },
      }),
    ).toBe('lockout 30 min to None');
    expect(
      requestChangeText(row(), {
        before: { max_requests: 3, lockout_seconds: null },
        after: { max_requests: 4, lockout_seconds: 60 },
      }),
    ).toBe('3 per 10 min to 4 per 10 min · lockout None to 1 min');
    expect(
      requestChangeText(row(), {
        before: { fail_closed: false },
        after: { fail_closed: true },
      }),
    ).toBe('if the limiter is down, Let requests through to Refuse requests');
    expect(
      requestChangeText(row({ fail_closed: true }), {
        before: { max_requests: 3, fail_closed: true },
        after: { max_requests: 5, fail_closed: false },
      }),
    ).toBe(
      '3 per 10 min to 5 per 10 min · if the limiter is down, Refuse requests to Let requests through',
    );
  });
  test('ignores what it cannot read', () => {
    expect(requestChangeText(row(), null)).toBe('');
    expect(requestChangeText(row(), { before: 'x', after: { max_requests: '9' } })).toBe('');
    expect(requestChangeText(row(), { after: { is_active: false } })).toBe('');
    expect(requestChangeText(row(), { after: { fail_closed: 'yes' } })).toBe('');
  });
});
