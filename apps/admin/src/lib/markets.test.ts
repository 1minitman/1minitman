import { describe, expect, test } from 'vitest';
import {
  centreText,
  cityStatusLabel,
  countryName,
  defaultTarget,
  emergencyNote,
  hasVerifiedEmergency,
  isCityStatus,
  languagesInOrder,
  marketText,
  opens,
  requestedStatus,
  statusEffect,
  statusErrors,
  statusWord,
  type Country,
  type Language,
} from './markets';

const ADMIN = '00000000-0000-4000-8000-0000000000a1';
const country = (change: Partial<Country> = {}): Country => ({
  iso2: 'NG',
  name_key: 'country.ng',
  dial_code: '+234',
  emergency_number: '112',
  emergency_number_verified_by: ADMIN,
  emergency_number_verified_at: '2026-11-18T10:00:00.000Z',
  is_launch_market: true,
  allows_international: false,
  default_locale: 'en',
  timezone_default: 'Africa/Lagos',
  default_market_status: null,
  approval_id: null,
  created_at: '2026-07-01T00:00:00.000Z',
  updated_at: '2026-07-01T00:00:00.000Z',
  ...change,
});
const language = (code: string, popularity: number): Language => ({
  code,
  name_key: `language.${code}`,
  native_name: code,
  aliases: [],
  is_app_locale: false,
  popularity,
  is_active: true,
  etag: '"1"',
});
const REASON = 'Legal review done; diaspora returners.';

describe('labels', () => {
  test('statuses', () => {
    expect(cityStatusLabel('beta')).toBe('Beta · invite only');
    expect(cityStatusLabel(null)).toBe('—');
    expect(statusWord('waitlist')).toBe('the waitlist');
    expect(statusEffect('beta', 'Accra')).toBe('Members in Accra could sign up with an invite.');
    expect(isCityStatus('live')).toBe(true);
    expect(isCityStatus('closed')).toBe(false);
    expect(isCityStatus(3)).toBe(false);
  });

  test('a country by name when known, else by ISO code (GAP-MOD02-67)', () => {
    expect(countryName(country(), new Map([['country.ng', 'Nigeria']]))).toBe('Nigeria');
    expect(countryName(country(), new Map())).toBe('NG');
  });

  test('the market column', () => {
    expect(marketText(country())).toBe('Launch market');
    const other = { is_launch_market: false };
    expect(marketText(country({ ...other, default_market_status: 'waitlist' }))).toBe('Waitlist');
    expect(marketText(country({ ...other, default_market_status: null }))).toBe('—');
  });

  test("the emergency number's note (GAP-MOD02-68)", () => {
    const names = new Map([[ADMIN, 'Femi Ojo']]);
    expect(emergencyNote(country(), names)).toMatch(/^Verified by Femi Ojo · /);
    expect(emergencyNote(country(), new Map())).toMatch(/^Verified · /);
    expect(emergencyNote(country({ emergency_number_verified_by: null }), names)).toMatch(
      /^Verified · /,
    );
    expect(emergencyNote(country({ emergency_number_verified_at: null }), names)).toBe(
      'Not verified',
    );
    expect(emergencyNote(country({ emergency_number: null }), names)).toBe('Not set');
  });

  test('centre and languages', () => {
    expect(centreText({ latitude: 5.6037, longitude: -0.187 })).toBe('5.6037, −0.1870');
    const ordered = languagesInOrder([language('yo', 90), language('en', 100), language('ig', 90)]);
    expect(ordered.map((row) => row.code)).toEqual(['en', 'ig', 'yo']);
  });
});

describe('rule 23 (GAP-MOD02-72)', () => {
  test('only a set and verified number counts', () => {
    expect(hasVerifiedEmergency(country())).toBe(true);
    expect(hasVerifiedEmergency(country({ emergency_number_verified_at: null }))).toBe(false);
    expect(hasVerifiedEmergency(country({ emergency_number: null }))).toBe(false);
    expect(hasVerifiedEmergency(undefined)).toBe(false);
  });
  test('opening is live or beta', () => {
    expect(opens('live')).toBe(true);
    expect(opens('beta')).toBe(true);
    expect(opens('waitlist')).toBe(false);
  });
});

describe('changing a status', () => {
  test('starts on the next step', () => {
    expect(defaultTarget('waitlist')).toBe('beta');
    expect(defaultTarget(null)).toBe('beta');
    expect(defaultTarget('beta')).toBe('live');
    expect(defaultTarget('live')).toBe('beta');
  });

  test('needs another status, the legal review when opening, and a reason (GAP-MOD02-70)', () => {
    const fields = (current: 'live' | 'beta' | 'waitlist' | null, draft: object) =>
      statusErrors(
        { market_status: current },
        { status: 'beta', legal: false, reason: '', ...draft },
      ).map((error) => error.field);
    expect(fields('waitlist', { legal: true, reason: REASON })).toEqual([]);
    expect(fields('beta', { legal: true, reason: REASON })).toEqual(['status']);
    expect(fields('waitlist', { reason: REASON })).toEqual(['legal']);
    expect(fields('live', { status: 'waitlist', reason: REASON })).toEqual([]);
    expect(fields('waitlist', { legal: true, reason: 'shrt' })).toEqual(['reason']);
  });

  test("a request's status from its payload", () => {
    expect(requestedStatus({ before: {}, after: { market_status: 'beta' } })).toBe('beta');
    expect(requestedStatus({ after: { market_status: 'open' } })).toBeNull();
    expect(requestedStatus({ after: { is_popular: true } })).toBeNull();
    expect(requestedStatus(null)).toBeNull();
  });
});
