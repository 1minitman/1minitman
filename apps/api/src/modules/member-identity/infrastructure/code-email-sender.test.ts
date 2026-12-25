import { describe, expect, test } from 'bun:test';
import { minutesLeft } from './code-email-sender';

// P-0977 (TRX-752): N39's `{minutes}` is the code's life from now, rounded up (coordinator,
// 24 Dec 2026), and never less than 1: a code that expires in 61 seconds says 2 minutes.
describe('minutesLeft (N39 {minutes})', () => {
  const now = new Date('2026-12-25T09:00:00.000Z');
  const later = (ms: number) => new Date(now.getTime() + ms);

  test('rounds up to whole minutes', () => {
    expect(minutesLeft(later(61_000), now)).toBe(2);
    expect(minutesLeft(later(600_000), now)).toBe(10);
    expect(minutesLeft(later(599_001), now)).toBe(10);
    expect(minutesLeft(later(60_000), now)).toBe(1);
  });

  test('never says less than one minute', () => {
    expect(minutesLeft(later(1_000), now)).toBe(1);
    expect(minutesLeft(later(0), now)).toBe(1);
    expect(minutesLeft(later(-5_000), now)).toBe(1);
  });
});
