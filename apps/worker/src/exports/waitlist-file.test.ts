import { describe, expect, test } from 'bun:test';
import { planOf } from '../jobs/exports-admin-build';
import { addressAllowed, WAITLIST_KIND, WAITLIST_MODULE } from './waitlist-file';

// MOD-15-API-08b (P-0645): the A29 waitlist plan and the address rule, without a database. The
// file itself is proven in jobs/waitlist-notify-launch.integration.test.ts.

describe('planOf: the waitlist plan (MOD-15-API-08b)', () => {
  const claim = (values: Record<string, unknown>) =>
    ({
      id: 'e1',
      module: WAITLIST_MODULE,
      kind: WAITLIST_KIND,
      format: 'csv',
      filters: { city_id: 7, country: 'NG' },
      ...values,
    }) as never;

  test('an A29 waitlist claim plans the waitlist file with its filters', () => {
    expect(planOf(claim({}))).toEqual({
      kind: 'waitlist',
      filters: { city_id: 7, country: 'NG' },
    });
  });

  test('another format, or a filter the list does not know, is refused', () => {
    expect(() => planOf(claim({ format: 'jsonl' }))).toThrow('format');
    expect(() => planOf(claim({ filters: { email: 'x@example.test' } }))).toThrow('filters');
  });
});

describe('addressAllowed (coordinator, 16 Dec 2026)', () => {
  test('only an opted-in entry that is confirmed, invited or notified', () => {
    const cases = ['pending', 'confirmed', 'invited', 'notified', 'deleted'].flatMap((status) =>
      [true, false].map((optIn) => ({
        status,
        optIn,
        allowed: addressAllowed({ status, marketing_opt_in: optIn } as never),
      })),
    );
    expect(cases.filter((c) => c.allowed).map((c) => c.status)).toEqual([
      'confirmed',
      'invited',
      'notified',
    ]);
    expect(cases.filter((c) => c.allowed).every((c) => c.optIn)).toBe(true);
  });
});
