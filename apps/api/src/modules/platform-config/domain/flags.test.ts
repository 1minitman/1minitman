import { describe, expect, test } from 'bun:test';
import {
  evaluateFlag,
  parseFlagRules,
  parseVersion,
  rolloutBucket,
  rulesMatch,
  type FlagCaller,
  type FlagRow,
} from './flags';

// MOD-02 rule 8 and GAP-MOD02-14 (TRX-128): the flag evaluator.
const A = '00000000-0000-7000-8000-000000000001';
const B = '00000000-0000-7000-8000-000000000002';
const flag = (over: Partial<FlagRow> = {}): FlagRow => ({
  key: 'calls.enabled',
  enabled: true,
  rolloutPercent: 100,
  rules: {},
  isKillSwitch: false,
  ...over,
});
const member: FlagCaller = {
  userId: A,
  platform: 'ios',
  country: 'NG',
  role: 'ACTIVE',
  appVersion: '1.4.0',
};

describe('rollout bucket', () => {
  test('is the first 4 bytes of SHA-256(<flag_key>:<user_id>), big-endian, mod 100', () => {
    // Reference values computed outside this code (Python hashlib), so clients can check theirs.
    expect(rolloutBucket('calls.enabled', A)).toBe(34);
    expect(rolloutBucket('calls.enabled', B)).toBe(47);
    expect(rolloutBucket('groups.enabled', A)).toBe(57);
  });

  test('hashes the user id in lower case, so an upper-case id gives the same bucket', () => {
    const id = '0194f3a2-7c1d-7b2e-9f00-abcdef123456';
    expect(rolloutBucket('calls.enabled', id.toUpperCase())).toBe(
      rolloutBucket('calls.enabled', id),
    );
    // Reference computed outside this code (Python hashlib) for the lower-case id.
    expect(rolloutBucket('calls.enabled', id)).toBe(20);
  });

  test('is stable for a member and spread across members', () => {
    expect(rolloutBucket('calls.enabled', A)).toBe(rolloutBucket('calls.enabled', A));
    const buckets = Array.from({ length: 2000 }, (_, i) => rolloutBucket('x.y', `member-${i}`));
    expect(Math.min(...buckets)).toBe(0);
    expect(Math.max(...buckets)).toBe(99);
    const under50 = buckets.filter((b) => b < 50).length / buckets.length;
    expect(under50).toBeGreaterThan(0.45);
    expect(under50).toBeLessThan(0.55);
  });
});

describe('rollout_percent 0, 1, 99 and 100', () => {
  test('0 is off for everyone and 100 on for everyone', () => {
    expect(evaluateFlag(flag({ rolloutPercent: 0 }), member, undefined)).toEqual({ on: false });
    expect(evaluateFlag(flag({ rolloutPercent: 100 }), member, undefined)).toEqual({ on: true });
  });

  test('a member is on exactly when the bucket is below the percent', () => {
    // A's bucket for calls.enabled is 34.
    expect(evaluateFlag(flag({ rolloutPercent: 34 }), member, undefined).on).toBe(false);
    expect(evaluateFlag(flag({ rolloutPercent: 35 }), member, undefined).on).toBe(true);
    expect(evaluateFlag(flag({ rolloutPercent: 1 }), member, undefined).on).toBe(false);
    expect(evaluateFlag(flag({ rolloutPercent: 99 }), member, undefined).on).toBe(true);
  });

  test('a caller with no member id is on only at 100', () => {
    const anonymous: FlagCaller = { platform: 'ios' };
    expect(evaluateFlag(flag({ rolloutPercent: 99 }), anonymous, undefined).on).toBe(false);
    expect(evaluateFlag(flag({ rolloutPercent: 100 }), anonymous, undefined).on).toBe(true);
  });

  test('a disabled flag is off whatever the percent', () => {
    expect(evaluateFlag(flag({ enabled: false }), member, undefined).on).toBe(false);
  });
});

describe('rules', () => {
  test('{} targets everyone; each present field must match (AND)', () => {
    expect(rulesMatch({}, {})).toBe(true);
    const rules = parseFlagRules({ platforms: ['ios'], countries: ['NG'], roles: ['ACTIVE'] })!;
    expect(rulesMatch(rules, member)).toBe(true);
    expect(rulesMatch(rules, { ...member, platform: 'android' })).toBe(false);
    expect(rulesMatch(rules, { ...member, country: 'GH' })).toBe(false);
    expect(rulesMatch(rules, { ...member, role: 'SUPER' })).toBe(false);
  });

  test('a field the caller does not have never matches', () => {
    expect(rulesMatch(parseFlagRules({ roles: ['BASIC'] })!, { platform: 'ios' })).toBe(false);
    expect(rulesMatch(parseFlagRules({ platforms: ['web'] })!, {})).toBe(false);
    expect(rulesMatch(parseFlagRules({ countries: ['NG'] })!, {})).toBe(false);
    expect(rulesMatch(parseFlagRules({ app_version: { min: '1.0.0' } })!, {})).toBe(false);
    expect(
      rulesMatch(parseFlagRules({ app_version: { min: '1.0.0' } })!, { appVersion: '1.x' }),
    ).toBe(false);
  });

  test('app version bounds are inclusive and compare as numbers', () => {
    const rules = parseFlagRules({ app_version: { min: '1.4.0', max: '1.10.2' } })!;
    expect(rulesMatch(rules, { appVersion: '1.4.0' })).toBe(true);
    expect(rulesMatch(rules, { appVersion: '1.10.2' })).toBe(true);
    expect(rulesMatch(rules, { appVersion: '1.9.0' })).toBe(true);
    expect(rulesMatch(rules, { appVersion: '1.3.9' })).toBe(false);
    expect(rulesMatch(rules, { appVersion: '1.10.3' })).toBe(false);
    expect(rulesMatch(rules, { appVersion: '2.0.0' })).toBe(false);
    expect(
      rulesMatch(parseFlagRules({ app_version: { max: '2.0.0' } })!, { appVersion: '0.1.0' }),
    ).toBe(true);
  });

  test('rules that are not the agreed shape turn the flag off and say so', () => {
    for (const rules of [
      { platform: ['ios'] },
      { platforms: ['symbian'] },
      { countries: ['ng'] },
      { roles: ['ADMIN'] },
      { app_version: { min: '1.0' } },
      { app_version: { from: '1.0.0' } },
      'everyone',
      null,
    ]) {
      expect(parseFlagRules(rules)).toBeNull();
      expect(evaluateFlag(flag({ rules }), member, undefined)).toEqual({
        on: false,
        invalidRules: true,
      });
    }
  });

  test('rules are checked before the rollout', () => {
    const rules = { countries: ['GH'] };
    expect(evaluateFlag(flag({ rules }), member, undefined).on).toBe(false);
    expect(evaluateFlag(flag({ rules }), { ...member, country: 'GH' }, undefined).on).toBe(true);
  });

  test('versions are MAJOR.MINOR.PATCH only', () => {
    expect(parseVersion('1.20.3')).toEqual([1, 20, 3]);
    for (const text of ['1.2', '01.2.3', '1.2.3-beta', 'v1.2.3', '']) {
      expect(parseVersion(text)).toBeNull();
    }
  });
});

describe('overrides', () => {
  test("a member's override wins over enabled, rollout and rules", () => {
    expect(evaluateFlag(flag({ enabled: false }), member, true).on).toBe(true);
    expect(evaluateFlag(flag({ rolloutPercent: 0 }), member, true).on).toBe(true);
    expect(evaluateFlag(flag({ rules: { countries: ['GH'] } }), member, true).on).toBe(true);
    expect(evaluateFlag(flag(), member, false).on).toBe(false);
  });

  test('an override even wins over rules that do not parse', () => {
    expect(evaluateFlag(flag({ rules: { bogus: true } }), member, true)).toEqual({ on: true });
  });

  test('a kill switch that is off stays off, overrides included (GAP-MOD02-14)', () => {
    // A deliberate departure from rule 8's "an override wins": an emergency kill holds for all.
    const killed = flag({ isKillSwitch: true, enabled: false });
    expect(evaluateFlag(killed, member, true)).toEqual({ on: false });
    expect(evaluateFlag(flag({ isKillSwitch: true }), member, false).on).toBe(false);
    expect(evaluateFlag(flag({ isKillSwitch: true }), member, undefined).on).toBe(true);
  });
});
