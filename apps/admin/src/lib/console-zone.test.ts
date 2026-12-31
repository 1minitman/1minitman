import { afterEach, describe, expect, it } from 'vitest';
import { formatClock, formatDay, formatDayTime } from '../auth/format';
import { timeIn } from './audit';
import { consoleZone, knownZone, setConsoleZone, zoneOption } from './console-zone';

// P-1349 (TRX-1124; GAP-MOD00-05): every console date follows the admin's display zone.
afterEach(() => setConsoleZone(undefined));

describe('the console zone', () => {
  it('is unset until GET /me sets it, and only to a zone the browser knows', () => {
    expect(consoleZone()).toBeUndefined();
    expect(zoneOption()).toEqual({});
    setConsoleZone('Asia/Tokyo');
    expect(consoleZone()).toBe('Asia/Tokyo');
    expect(zoneOption()).toEqual({ timeZone: 'Asia/Tokyo' });
    for (const zone of [null, undefined, '', 'Not/AZone']) {
      setConsoleZone(zone);
      expect(consoleZone()).toBeUndefined();
    }
    expect(knownZone('UTC')).toBe('UTC');
  });

  it('the shared formatters render in it: the clock, and the day across midnight', () => {
    setConsoleZone('Asia/Tokyo');
    // 20:30 UTC on 31 Dec is 05:30 on 1 Jan in Tokyo.
    expect(formatClock('2026-12-31T20:30:00Z')).toBe('05:30');
    expect(formatDay('2026-12-31T20:30:00Z')).toBe('1 Jan 2027');
    expect(formatDayTime('2026-12-31T20:30:00Z')).toBe('1 Jan 2027, 05:30');
    setConsoleZone('UTC');
    expect(formatDayTime('2026-12-31T20:30:00Z')).toBe('31 Dec 2026, 20:30');
  });

  it("the audit log's time uses it when no zone is given, and the given zone otherwise", () => {
    setConsoleZone('Asia/Tokyo');
    expect(timeIn('2026-12-31T20:30:00Z')).toBe('1 Jan 2027, 05:30:00');
    expect(timeIn('2026-12-31T20:30:00Z', 'UTC')).toBe('31 Dec 2026, 20:30:00');
  });
});
