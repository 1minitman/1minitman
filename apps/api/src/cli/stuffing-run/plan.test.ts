import { describe, expect, test } from 'bun:test';
import { planSends, startAt } from './plan';

// How the credential-stuffing run sends (P-1268, TRX-1042): under `login.ip` by default, inside one
// detection window, with a warning when the threshold cannot be reached that way.

const LOGIN_IP = { max: 50, windowSeconds: 900 }; // as seeded

describe('stuffing run plan', () => {
  test('under the limiter: the threshold and a margin, in one batch when they fit', () => {
    expect(
      planSends({ window_minutes: 15, threshold: 20 }, LOGIN_IP, { pastLimiter: false }),
    ).toEqual({
      sends: 22,
      batchSize: 48,
      spacingSeconds: 905,
      durationSeconds: 0,
      reachable: true,
      warnings: [],
    });
  });

  test('a threshold past what the limiter allows in the window is unreachable, with a warning', () => {
    const plan = planSends({ window_minutes: 15, threshold: 100 }, LOGIN_IP, {
      pastLimiter: false,
    });
    expect(plan).toMatchObject({ sends: 48, reachable: false });
    expect(plan.warnings[0]).toContain('cannot be reached under login.ip (50 per 900 s)');
    expect(plan.warnings[0]).toContain('--past-limiter');
  });

  test('a longer window takes several batches, one per limiter span', () => {
    const plan = planSends({ window_minutes: 60, threshold: 100 }, LOGIN_IP, {
      pastLimiter: false,
    });
    expect(plan).toMatchObject({
      sends: 102,
      batchSize: 48,
      durationSeconds: 2 * 905,
      reachable: true,
    });
  });

  test('--past-limiter sends everything at once and says the refusals are not counted', () => {
    const plan = planSends({ window_minutes: 15, threshold: 100 }, LOGIN_IP, { pastLimiter: true });
    expect(plan).toMatchObject({ sends: 102, batchSize: 102, durationSeconds: 0, reachable: true });
    expect(plan.warnings[0]).toContain('refused (429) and not counted');
  });

  test('--count replaces the threshold and margin; below the threshold it warns', () => {
    const plan = planSends({ window_minutes: 15, threshold: 10 }, LOGIN_IP, {
      pastLimiter: false,
      count: 4,
    });
    expect(plan).toMatchObject({ sends: 4, reachable: false });
    expect(plan.warnings[0]).toContain('below the threshold 10');
  });

  test('sending starts now when it fits in the window, else at the next window', () => {
    const plan = planSends({ window_minutes: 15, threshold: 20 }, LOGIN_IP, { pastLimiter: false });
    const early = new Date('2026-12-30T10:01:00Z');
    expect(startAt(early, 15, plan, 2)).toEqual(early);
    // 22 sends at 2 a second and 30 s of slack fit in the last minute.
    const late = new Date('2026-12-30T10:14:00Z');
    expect(startAt(late, 15, plan, 2)).toEqual(late);
    expect(startAt(new Date('2026-12-30T10:14:40Z'), 15, plan, 2)).toEqual(
      new Date('2026-12-30T10:15:00Z'),
    );
  });
});
