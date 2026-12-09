import { describe, expect, test } from 'bun:test';
import {
  localTime,
  lockHours,
  lookbackDays,
  networkPrefix,
  offHours,
  repeatedFailures,
  spray,
  withinOffHours,
} from './alert-settings';

describe('alert settings (MOD-01-API-09 (a))', () => {
  test('the seeded thresholds read as they are written', () => {
    expect(repeatedFailures({ count: 5, window_minutes: 15 })).toEqual({
      count: 5,
      windowMinutes: 15,
    });
    expect(spray({ emails: 3, window_minutes: 15 })).toEqual({ emails: 3, windowMinutes: 15 });
    expect(networkPrefix({ v4: 24, v6: 48 })).toEqual({ v4: 24, v6: 48 });
    expect(lookbackDays(90)).toBe(90);
    expect(lockHours(24)).toBe(24);
  });

  test('a missing or malformed value turns the rule off instead of guessing', () => {
    for (const bad of [null, undefined, 'x', [], {}, { count: 0, window_minutes: 15 }]) {
      expect(repeatedFailures(bad)).toBeNull();
    }
    expect(repeatedFailures({ count: 5, window_minutes: 1.5 })).toBeNull();
    expect(spray({ emails: 3 })).toBeNull();
    expect(spray({ emails: -1, window_minutes: 15 })).toBeNull();
    expect(networkPrefix({ v4: 33, v6: 48 })).toBeNull();
    expect(networkPrefix({ v4: 24, v6: 129 })).toBeNull();
    expect(lookbackDays('90')).toBeNull();
    expect(lockHours(0)).toBeNull();
  });

  test('the off-hours window: HH:MM local times and a known zone', () => {
    expect(offHours({ start: '00:00', end: '05:00', tz: 'Africa/Lagos' })).toEqual({
      start: 0,
      end: 300,
      zone: 'Africa/Lagos',
    });
    expect(offHours({ start: '0:00', end: '05:00', tz: 'Africa/Lagos' })).toBeNull();
    expect(offHours({ start: '05:00', end: '05:00', tz: 'Africa/Lagos' })).toBeNull();
    expect(offHours({ start: '00:00', end: '24:00', tz: 'Africa/Lagos' })).toBeNull();
    expect(offHours({ start: '00:00', end: '05:00', tz: 'Not/AZone' })).toBeNull();
    expect(offHours({ start: '00:00', end: '05:00' })).toBeNull();
    expect(offHours(null)).toBeNull();
  });

  test('local time is read in the zone, not in UTC', () => {
    // Lagos is UTC+1 all year.
    expect(localTime(new Date('2026-12-08T01:30:00Z'), 'Africa/Lagos')).toEqual({
      minutes: 150,
      text: '02:30',
    });
    expect(localTime(new Date('2026-12-08T23:05:00Z'), 'Africa/Lagos').text).toBe('00:05');
  });

  test('a window inside one day, and one that wraps past midnight', () => {
    const night = { start: 0, end: 300, zone: 'Africa/Lagos' };
    expect(withinOffHours(new Date('2026-12-07T23:00:00Z'), night)).toBe(true); // 00:00
    expect(withinOffHours(new Date('2026-12-08T03:59:00Z'), night)).toBe(true); // 04:59
    expect(withinOffHours(new Date('2026-12-08T04:00:00Z'), night)).toBe(false); // 05:00
    const wrap = { start: 22 * 60, end: 5 * 60, zone: 'UTC' };
    expect(withinOffHours(new Date('2026-12-08T22:00:00Z'), wrap)).toBe(true);
    expect(withinOffHours(new Date('2026-12-08T02:00:00Z'), wrap)).toBe(true);
    expect(withinOffHours(new Date('2026-12-08T12:00:00Z'), wrap)).toBe(false);
  });
});
