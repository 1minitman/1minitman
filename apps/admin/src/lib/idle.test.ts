import { describe, expect, it } from 'vitest';
import { idlePhase, minutesLeft } from './idle';

const MINUTE = 60_000;
const start = 1_800_000_000_000;
const times = { idleExpiresAt: start + 30 * MINUTE, expiresAt: start + 480 * MINUTE };

describe('idlePhase', () => {
  it('is quiet until the warning time, warns until the idle expiry, then is locked', () => {
    expect(idlePhase(start, times, 5)).toBe('active');
    expect(idlePhase(start + 25 * MINUTE - 1, times, 5)).toBe('active');
    expect(idlePhase(start + 25 * MINUTE, times, 5)).toBe('warning');
    expect(idlePhase(start + 30 * MINUTE - 1, times, 5)).toBe('warning');
    expect(idlePhase(start + 30 * MINUTE, times, 5)).toBe('locked');
  });

  it('does not warn when the setting could not be read; the lock still follows the API', () => {
    expect(idlePhase(start + 29 * MINUTE, times, null)).toBe('active');
    expect(idlePhase(start + 29 * MINUTE, times, 0)).toBe('active');
    expect(idlePhase(start + 30 * MINUTE, times, null)).toBe('locked');
  });

  it('near the absolute end says the session is ending: keep-alive cannot move that', () => {
    const capped = { idleExpiresAt: start + 480 * MINUTE, expiresAt: start + 480 * MINUTE };
    expect(idlePhase(start + 474 * MINUTE, capped, 5)).toBe('active');
    expect(idlePhase(start + 476 * MINUTE, capped, 5)).toBe('ending');
    expect(idlePhase(start + 480 * MINUTE, capped, 5)).toBe('ended');
    // Past the end, a session that was also idle has ended, not locked.
    expect(idlePhase(start + 481 * MINUTE, times, 5)).toBe('ended');
  });
});

describe('minutesLeft', () => {
  it('rounds to the nearest minute, and is 0 under a minute', () => {
    expect(minutesLeft(start, start + 5 * MINUTE)).toBe(5);
    expect(minutesLeft(start, start + 4 * MINUTE + 40_000)).toBe(5);
    expect(minutesLeft(start, start + 4 * MINUTE + 20_000)).toBe(4);
    expect(minutesLeft(start, start + MINUTE)).toBe(1);
    expect(minutesLeft(start, start + MINUTE - 1)).toBe(0);
    expect(minutesLeft(start, start - MINUTE)).toBe(0);
  });
});
