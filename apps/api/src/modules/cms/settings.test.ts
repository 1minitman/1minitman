import { describe, expect, test } from 'bun:test';
import {
  checkSetting,
  isAllowedRedirectHost,
  needsApproval,
  redirectIssues,
} from './domain/settings';
import { SETTINGS_INTEGER_COLUMNS, safeInteger } from './infrastructure/settings-store';

// MOD-15-API-04 (P-0579, TRX-364): the redirect targets the CMS allows, the shape of a redirect,
// and rule 14 on emergency numbers.

const codes = (from_path: string, to_target: string | null, code = 301) =>
  redirectIssues({ from_path, to_target, code }).map((i) => [i.reason, i.code].join(':'));

describe('redirect targets (TRX-364)', () => {
  test('our hosts, our subdomains and the two store hosts', () => {
    for (const target of [
      'https://1minitman.com/download',
      'https://status.1minitman.com',
      'https://a.b.1minitman.com/x',
      'https://apps.apple.com/app/id1',
      'https://play.google.com/store/apps/details?id=x',
    ]) {
      expect({ target, ok: isAllowedRedirectHost(target) }).toEqual({ target, ok: true });
    }
  });

  test('lookalikes, other hosts, http and credentials are refused', () => {
    for (const target of [
      'https://evil1minitman.com',
      'https://1minitman.com.evil.example',
      'https://evil.example/1minitman.com',
      'https://1minitman.co',
      'https://xapps.apple.com',
      'https://apps.apple.com.evil.example',
      'https://play.google.com.evil.example',
      'https://evil.example',
      'http://1minitman.com',
      'https://u:p@1minitman.com',
      '//1minitman.com',
    ]) {
      expect({ target, ok: isAllowedRedirectHost(target) }).toEqual({ target, ok: false });
    }
  });

  test('a redirect: a site path, a target that fits its code, never itself', () => {
    expect(codes('/old', '/new')).toEqual([]);
    expect(codes('/status', 'https://status.1minitman.com')).toEqual([]);
    expect(codes('/gone', null, 410)).toEqual([]);
    // Each check's reason, and the registry field code it is sent as (P-0631).
    expect(codes('/gone', '/new', 410)).toEqual(['no_target:not_allowed']);
    expect(codes('/old', null)).toEqual(['required:required']);
    expect(codes('/old', '/old')).toEqual(['loop:not_allowed']);
    expect(codes('/old', 'https://evil.example')).toEqual(['host_not_allowed:not_allowed']);
    expect(codes('/old?x=1', '/new')).toEqual(['invalid:invalid_format']);
    expect(codes('//old', '/new')).toEqual(['invalid:invalid_format']);
  });
});

describe('site settings (rule 14)', () => {
  test('maintenance and emergency numbers go through approval; the rest do not', () => {
    expect(['maintenance', 'emergency_numbers'].map(needsApproval)).toEqual([true, true]);
    expect(['banner', 'support_reply_times'].map(needsApproval)).toEqual([false, false]);
  });

  // P-1429 (TRX-1204, GAP-MOD15-08): `countries` is the number's only source (TRX-022), so the
  // setting holds the website's text about each country's line and never a number.
  test('P-1429: emergency numbers hold a country and its text; a number or its verification is refused', () => {
    expect(
      checkSetting('emergency_numbers', [
        { country: 'NG', service: { en: 'Police, fire and ambulance' } },
        { country: 'GH' },
      ]).ok,
    ).toBe(true);
    for (const extra of [
      { number: '112' },
      { verified_by: 'legal' },
      { verified_at: '2026-12-01T00:00:00Z' },
      { number: '112', verified_by: 'legal', verified_at: '2026-12-01T00:00:00Z' },
    ]) {
      expect(checkSetting('emergency_numbers', [{ country: 'NG', ...extra }])).toMatchObject({
        ok: false,
        code: 'validation',
      });
    }
  });

  test('a value against its schema; undefined and unknown keys refused', () => {
    expect(checkSetting('support_reply_times', { en: 'About an hour' }).ok).toBe(true);
    expect(checkSetting('support_reply_times', { fr: 'Une heure' })).toMatchObject({ ok: false });
    expect(checkSetting('family', [])).toMatchObject({
      ok: false,
      errors: [{ code: 'not_allowed', reason: 'key_not_defined' }],
    });
    expect(checkSetting('theme', {})).toMatchObject({
      ok: false,
      errors: [{ code: 'not_allowed', reason: 'unknown_key' }],
    });
  });
});

// #574: `redirects.hits` is a bigint, which Postgres hands back as text; the contract says number.
describe('safeInteger', () => {
  test('a bigint read as text becomes a number; anything else throws, never passes through', () => {
    expect(SETTINGS_INTEGER_COLUMNS.has('hits')).toBe(true);
    expect(safeInteger('42')).toBe(42);
    expect(safeInteger(7)).toBe(7);
    for (const bad of ['9007199254740993', 'x', '1.5', null, {}]) {
      expect(() => safeInteger(bad)).toThrow();
    }
  });
});
