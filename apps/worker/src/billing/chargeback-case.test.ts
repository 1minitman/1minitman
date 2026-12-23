import { describe, expect, test } from 'bun:test';
import { chargebackCaseSlaMinutes, DEFAULT_CHARGEBACK_CASE_SLA_MINUTES } from './chargeback-case';

// P-0870 (MOD-10 rule 23): the chargeback review case's SLA from `remote_config`.

describe('the chargeback review case SLA', () => {
  test('a positive whole number of minutes is used as set', () => {
    expect(chargebackCaseSlaMinutes(90)).toBe(90);
  });

  test('a missing or malformed value is the seed (1440 minutes, GAP-MOD10-102)', () => {
    for (const value of [undefined, null, '90', 0, -5, 1.5, { minutes: 90 }]) {
      expect(chargebackCaseSlaMinutes(value)).toBe(DEFAULT_CHARGEBACK_CASE_SLA_MINUTES);
    }
    expect(DEFAULT_CHARGEBACK_CASE_SLA_MINUTES).toBe(1440);
  });
});
