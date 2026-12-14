import { describe, expect, test } from 'bun:test';
import {
  addDays,
  isoWeekStart,
  rotationDays,
  slotCount,
  slotOf,
  slotStartMinutes,
} from './spotlight-plan';

// Spotlight's calendar arithmetic (MOD-07-WRK-02, P-0436, TRX-240, GAP-MOD07-29).

describe('the Spotlight calendar', () => {
  test('the ISO week starts on Monday (UTC), Sunday included in the week before', () => {
    expect(isoWeekStart(new Date('2027-01-04T00:00:00Z'))).toBe('2027-01-04');
    expect(isoWeekStart(new Date('2027-01-06T23:59:59Z'))).toBe('2027-01-04');
    expect(isoWeekStart(new Date('2027-01-10T12:00:00Z'))).toBe('2027-01-04');
    expect(isoWeekStart(new Date('2027-01-03T12:00:00Z'))).toBe('2026-12-28');
    expect(addDays('2026-12-28', 7)).toBe('2027-01-04');
  });

  test('turn n is on the nth weekday listed, at most the rotations and at most three', () => {
    expect(rotationDays('2027-01-04', [1, 3, 5], 3)).toEqual([
      { turnNo: 1, day: '2027-01-04' },
      { turnNo: 2, day: '2027-01-06' },
      { turnNo: 3, day: '2027-01-08' },
    ]);
    expect(rotationDays('2027-01-04', [5, 1, 1], 3)).toEqual([
      { turnNo: 1, day: '2027-01-04' },
      { turnNo: 2, day: '2027-01-08' },
    ]);
    expect(rotationDays('2027-01-04', [1, 2, 3, 4], 5)).toHaveLength(3);
    expect(rotationDays('2027-01-04', [1, 3, 5], 1)).toEqual([{ turnNo: 1, day: '2027-01-04' }]);
    expect(rotationDays('2027-01-04', [], 3)).toEqual([]);
  });

  test('the window holds whole turns only', () => {
    expect(slotCount({ startHour: 19, endHour: 21 }, 30)).toBe(4);
    expect(slotCount({ startHour: 19, endHour: 21 }, 45)).toBe(2);
    expect(slotCount({ startHour: 19, endHour: 20 }, 90)).toBe(0);
  });

  test('earlier positions take earlier turns; several share a turn when members outnumber turns', () => {
    // 3 members, 4 turns: one each, in order.
    expect([1, 2, 3].map((p) => slotOf(p, 3, 4))).toEqual([0, 1, 2]);
    // 8 members, 4 turns: two to a turn.
    expect([1, 2, 3, 4, 5, 6, 7, 8].map((p) => slotOf(p, 8, 4))).toEqual([0, 0, 1, 1, 2, 2, 3, 3]);
    // Never past the last turn.
    expect(slotOf(9, 8, 4)).toBe(3);
    expect(slotOf(1, 0, 4)).toBe(0);
    expect(slotStartMinutes({ startHour: 19, endHour: 21 }, 3, 30)).toBe(19 * 60 + 90);
  });
});
