import { describe, expect, test } from 'bun:test';
import {
  cityWarnings,
  durationMs,
  isTimeZone,
  RUN_ERROR_MAX,
  runError,
  runRefusal,
  secretKeyPath,
  vendorHealth,
} from './platform-admin';

// MOD-02-API-06: the platform checks made before anything is written (rules 16, 17, 23;
// GAP-MOD02-24 to GAP-MOD02-29).

describe('rule 16: no secret-like key in vendor settings, at any depth', () => {
  test('the same keys as jsonb_has_secret_keys()', () => {
    for (const key of [
      'secret',
      'client_secret',
      'password',
      'PASSWD',
      'api_key',
      'apikey',
      'token',
      'private_key',
      'privatekey',
      'credentials',
      'auth_key',
      'AuthKey',
    ]) {
      expect(secretKeyPath({ [key]: 'x' })).toBe(`settings.${key}`);
    }
  });

  test('nested objects and lists; values are not keys', () => {
    expect(secretKeyPath({ plan: 'free', a: { b: [{ ok: 1 }, { token: 1 }] } })).toBe(
      'settings.a.b.1.token',
    );
    expect(secretKeyPath({ note: 'my password is long' })).toBeNull();
    expect(secretKeyPath({ services: ['pages', 'token'] })).toBeNull();
    expect(secretKeyPath({})).toBeNull();
    expect(secretKeyPath(null)).toBeNull();
  });
});

describe('time zones', () => {
  test('IANA names and UTC', () => {
    expect(isTimeZone('Africa/Lagos')).toBe(true);
    expect(isTimeZone('UTC')).toBe(true);
    expect(isTimeZone('Mars/Olympus')).toBe(false);
    expect(isTimeZone('EST')).toBe(false);
  });
});

describe('rule 23: opening a city where the country has no verified emergency number', () => {
  const unverified = { iso2: 'GH', emergency_number_verified_at: null };
  const verified = { iso2: 'NG', emergency_number_verified_at: '2026-12-01T00:00:00Z' };
  test('live and beta warn; waitlist, no status and a verified country do not', () => {
    expect(cityWarnings('live', unverified)).toEqual([
      { code: 'emergency_number_unverified', detail: 'GH has no verified emergency number' },
    ]);
    expect(cityWarnings('beta', unverified)).toHaveLength(1);
    expect(cityWarnings('waitlist', unverified)).toEqual([]);
    expect(cityWarnings(null, unverified)).toEqual([]);
    expect(cityWarnings(undefined, unverified)).toEqual([]);
    expect(cityWarnings('live', verified)).toEqual([]);
    expect(cityWarnings('live', null)).toEqual([]);
  });
});

describe("GAP-MOD02-27: a vendor card's health", () => {
  test('the latest probe decides; no probe is "not monitored"', () => {
    expect(
      vendorHealth(
        { checked_at: '2026-12-09T10:00:00Z', ok: true, latency_ms: 120 },
        {
          checks: 3,
          ok: 2,
        },
      ),
    ).toEqual({
      status: 'ok',
      last_checked_at: '2026-12-09T10:00:00.000Z',
      latency_ms: 120,
      checks_24h: 3,
      ok_rate_24h: 0.6667,
    });
    expect(
      vendorHealth({ checked_at: new Date(0), ok: false, latency_ms: null }, { checks: 0, ok: 0 })
        .status,
    ).toBe('failing');
    expect(vendorHealth(null, { checks: 0, ok: 0 })).toEqual({
      status: 'not_monitored',
      last_checked_at: null,
      latency_ms: null,
      checks_24h: 0,
      ok_rate_24h: null,
    });
  });
});

describe('job runs', () => {
  test('a failed run shows its message only, cut to the limit', () => {
    expect(runError('failed', { message: 'boom', stack: 'at secret.ts:1' })).toBe('boom');
    expect(runError('failed', { message: 'x'.repeat(900) })).toHaveLength(RUN_ERROR_MAX);
    expect(runError('failed', { stack: 'only a stack' })).toBeNull();
    expect(runError('failed', null)).toBeNull();
    expect(runError('failed', 'text')).toBeNull();
    expect(runError('completed', { message: 'done' })).toBeNull();
  });

  test('duration in milliseconds, never negative, null until both ends exist', () => {
    expect(durationMs('2026-12-09T10:00:00Z', '2026-12-09T10:00:01.250Z')).toBe(1250);
    expect(durationMs(new Date(2000), new Date(1000))).toBe(0);
    expect(durationMs(null, '2026-12-09T10:00:00Z')).toBeNull();
    expect(durationMs('2026-12-09T10:00:00Z', null)).toBeNull();
  });
});

describe('rule 17: run now and retry', () => {
  const allowed = { run_now_allowed: true, is_destructive: false, is_active: true };
  test('only an active job that allows it, never a destructive one', () => {
    expect(runRefusal(allowed)).toBeNull();
    expect(runRefusal({ ...allowed, run_now_allowed: false })).toBe(
      'this job cannot be run on demand',
    );
    expect(runRefusal({ ...allowed, is_destructive: true })).toBe(
      'a destructive job is never run on demand',
    );
    expect(runRefusal({ ...allowed, is_active: false })).toBe('this job is not active');
  });
});
