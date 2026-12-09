import { describe, expect, test } from 'bun:test';
import type { MaintenanceWindowRow } from './bootstrap';
import { clientPlatform, READ_ONLY_RETRY_AFTER_SECONDS, readOnlyState } from './read-only';

// MOD-02 rule 12 (TRX-135).
const now = new Date('2026-12-09T12:00:00Z');
const window = (over: Partial<MaintenanceWindowRow> = {}): MaintenanceWindowRow => ({
  kind: 'maintenance',
  platforms: ['ios', 'android', 'web'],
  startsAt: new Date('2026-12-09T11:00:00Z'),
  endsAt: new Date('2026-12-09T12:10:00.500Z'),
  cancelledAt: null,
  readOnly: true,
  messageKey: 'maintenance.default',
  statusPageUrl: null,
  ...over,
});

describe('readOnlyState (rule 12)', () => {
  test('no window, or no read-only window: writes pass', () => {
    expect(readOnlyState([], 'ios', now)).toEqual({ readOnly: false });
    expect(readOnlyState([window({ readOnly: false })], 'ios', now)).toEqual({ readOnly: false });
  });

  test('an active read-only window: refused until it ends, rounded up', () => {
    expect(readOnlyState([window()], 'ios', now)).toEqual({
      readOnly: true,
      retryAfterSeconds: 601,
    });
  });

  test('a window that has not started, has ended or was cancelled does not count', () => {
    expect(
      readOnlyState([window({ startsAt: new Date('2026-12-09T12:00:01Z') })], 'ios', now),
    ).toEqual({ readOnly: false });
    expect(readOnlyState([window({ endsAt: now })], 'ios', now)).toEqual({ readOnly: false });
    expect(readOnlyState([window({ cancelledAt: now })], 'ios', now)).toEqual({ readOnly: false });
  });

  test("only the caller's platform; an unnamed platform is refused by any", () => {
    const ios = window({ platforms: ['ios'] });
    expect(readOnlyState([ios], 'web', now)).toEqual({ readOnly: false });
    expect(readOnlyState([ios], 'ios', now).readOnly).toBe(true);
    expect(readOnlyState([ios], undefined, now).readOnly).toBe(true);
    expect(readOnlyState([window({ platforms: [] })], undefined, now)).toEqual({ readOnly: false });
  });

  test('several windows: retry after the last ends; no end gives the default', () => {
    const later = window({ endsAt: new Date('2026-12-09T13:00:00Z') });
    expect(
      readOnlyState([window(), later, window({ readOnly: false, endsAt: null })], 'ios', now),
    ).toEqual({ readOnly: true, retryAfterSeconds: 3600 });
    expect(readOnlyState([later, window({ endsAt: null })], 'ios', now)).toEqual({
      readOnly: true,
      retryAfterSeconds: READ_ONLY_RETRY_AFTER_SECONDS,
    });
  });

  test('clientPlatform keeps only platform_t values', () => {
    expect(clientPlatform('ios')).toBe('ios');
    expect(clientPlatform('web')).toBe('web');
    expect(clientPlatform('IOS')).toBeUndefined();
    expect(clientPlatform('desktop')).toBeUndefined();
    expect(clientPlatform(undefined)).toBeUndefined();
  });
});
