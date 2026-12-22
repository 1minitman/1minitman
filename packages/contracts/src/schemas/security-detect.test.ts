import { describe, expect, test } from 'bun:test';
import {
  DETECT_RULES,
  detectKey,
  detectThresholdsProblem,
  readDetectThresholds,
} from './security-detect';

// MOD-17-WRK-02a (P-0846, TRX-620): the threshold shapes the admin write checks and the worker
// reads (plan rule 8; coordinator, 22 Dec 2026).

describe('security.detect thresholds', () => {
  test('rule 8: null is off and always accepted; a value of the shape is read; anything else is refused and read as off', () => {
    const key = 'security.detect.credential_stuffing';
    expect(detectThresholdsProblem(key, null)).toBeNull();
    expect(detectThresholdsProblem(key, { window_minutes: 15, threshold: 50 })).toBeNull();
    expect(
      readDetectThresholds('credential_stuffing', { window_minutes: 15, threshold: 50 }),
    ).toEqual({
      window_minutes: 15,
      threshold: 50,
    });
    for (const bad of [
      { window_minutes: 0, threshold: 50 },
      { window_minutes: 1441, threshold: 50 },
      { window_minutes: 15, threshold: 0 },
      { window_minutes: 15, threshold: 1.5 },
      { window_minutes: 15 },
      { window_minutes: 15, threshold: 50, accounts: 3 },
      [15, 50],
      '15/50',
    ]) {
      expect(detectThresholdsProblem(key, bad)).toContain('window_minutes');
      expect(readDetectThresholds('credential_stuffing', bad)).toBeNull();
    }
  });

  test('password spraying needs accounts (at least 2); threshold is the most tries per account', () => {
    const key = 'security.detect.password_spraying';
    expect(
      detectThresholdsProblem(key, { window_minutes: 60, threshold: 2, accounts: 20 }),
    ).toBeNull();
    expect(detectThresholdsProblem(key, { window_minutes: 60, threshold: 2 })).toContain(
      'accounts',
    );
    expect(
      detectThresholdsProblem(key, { window_minutes: 60, threshold: 2, accounts: 1 }),
    ).toContain('accounts');
  });

  test('each of the eight rules has its key under security.detect.', () => {
    expect(DETECT_RULES.map((rule): string => detectKey(rule))).toEqual(
      DETECT_RULES.map((rule) => `security.detect.${rule}`),
    );
    expect(detectKey('password_spraying')).toBe('security.detect.password_spraying');
  });

  test('other keys are not this check', () => {
    expect(detectThresholdsProblem('security.detect.unknown', 'x')).toBeNull();
    expect(detectThresholdsProblem('discovery.daily_cap.basic', 'x')).toBeNull();
  });
});
