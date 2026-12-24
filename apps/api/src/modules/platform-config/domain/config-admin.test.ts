import { describe, expect, test } from 'bun:test';
import {
  BadCursorError,
  compareVersions,
  decodeCursor,
  encodeCursor,
  flagPatchKind,
  isWindowInForce,
  adminRuleProblem,
  registrySpec,
  remoteValueProblem,
  URL_KEY,
  urlValueProblem,
  versionPreview,
} from './config-admin';
import { REMOTE_CONFIG_KEYS } from '@1minitman/db';

// MOD-02-API-05: the checks the admin config endpoints make before anything is written
// (rules 4, 7, 9, 11; GAP-MOD02-19 to GAP-MOD02-21).

const ranged = (value_type: string, min: number | null = null, max: number | null = null) => ({
  value_type,
  min_value: min,
  max_value: max,
});

describe('rule 4: a remote-config value fits its type and range', () => {
  test('each type', () => {
    expect(remoteValueProblem(ranged('int'), 3)).toBeNull();
    expect(remoteValueProblem(ranged('int'), 3.5)).toBe('Expected a whole number');
    expect(remoteValueProblem(ranged('int'), '3')).toBe('Expected a whole number');
    expect(remoteValueProblem(ranged('number'), 3.5)).toBeNull();
    expect(remoteValueProblem(ranged('number'), Number.NaN)).toBe('Expected a number');
    expect(remoteValueProblem(ranged('bool'), false)).toBeNull();
    expect(remoteValueProblem(ranged('bool'), 0)).toBe('Expected true or false');
    expect(remoteValueProblem(ranged('string'), 'x')).toBeNull();
    expect(remoteValueProblem(ranged('string'), 1)).toBe('Expected text');
    expect(remoteValueProblem(ranged('json'), { a: 1 })).toBeNull();
    expect(remoteValueProblem(ranged('json'), [1])).toBeNull();
    expect(remoteValueProblem(ranged('json'), 'x')).toBe('Expected an object or a list');
    expect(remoteValueProblem(ranged('other'), 1)).toBe('The key has an unknown value type');
  });

  test('JSON null clears a key of any type (rule 2)', () => {
    expect(remoteValueProblem(ranged('int', 1, 5), null)).toBeNull();
  });

  test('inclusive bounds, as numbers or numeric text', () => {
    const row = { value_type: 'int', min_value: '5', max_value: '20' };
    expect(remoteValueProblem(row, 5)).toBeNull();
    expect(remoteValueProblem(row, 20)).toBeNull();
    expect(remoteValueProblem(row, 4)).toBe('At least 5');
    expect(remoteValueProblem(row, 21)).toBe('At most 20');
    expect(remoteValueProblem(ranged('number', null, 1.5), 1.6)).toBe('At most 1.5');
    expect(remoteValueProblem(ranged('number', 0), -1)).toBe('At least 0');
  });
});

describe('rule 9: versions compare by number, not text', () => {
  test('order', () => {
    expect(compareVersions('1.10.0', '1.9.9')).toBeGreaterThan(0);
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
    expect(compareVersions('0.9.0', '1.0.0')).toBeLessThan(0);
    expect(() => compareVersions('1.2', '1.2.3')).toThrow();
  });
});

describe('rule 11: an active window', () => {
  const now = new Date('2026-12-09T12:00:00Z');
  const at = (iso: string) => new Date(iso);
  test('started, not ended, not cancelled', () => {
    const base = { starts_at: at('2026-12-09T11:00:00Z'), ends_at: null, cancelled_at: null };
    expect(isWindowInForce(base, now)).toBe(true);
    expect(isWindowInForce({ ...base, starts_at: now }, now)).toBe(true);
    expect(isWindowInForce({ ...base, starts_at: at('2026-12-09T13:00:00Z') }, now)).toBe(false);
    expect(isWindowInForce({ ...base, ends_at: now }, now)).toBe(false);
    expect(isWindowInForce({ ...base, ends_at: at('2026-12-09T12:00:01Z') }, now)).toBe(true);
    expect(isWindowInForce({ ...base, cancelled_at: at('2026-12-09T11:30:00Z') }, now)).toBe(false);
  });
});

describe('rule 7: which flag PATCH runs at once', () => {
  const kill = { is_kill_switch: true, enabled: true };
  test('only enabled: false alone on an enabled kill switch', () => {
    expect(flagPatchKind(kill, { enabled: false })).toBe('kill');
    expect(flagPatchKind(kill, { enabled: false, rollout_percent: 0 })).toBe('approval');
    expect(flagPatchKind(kill, { enabled: true })).toBe('approval');
    expect(flagPatchKind({ ...kill, enabled: false }, { enabled: false })).toBe('approval');
    expect(flagPatchKind({ ...kill, is_kill_switch: false }, { enabled: false })).toBe('approval');
  });
});

describe('GAP-MOD02-20: the devices a version pair leaves behind', () => {
  test('counts and shares; unparseable versions count as devices only', () => {
    const preview = versionPreview(
      [
        { app_version: '1.0.0', devices: 2 },
        { app_version: '1.1.0', devices: 3 },
        { app_version: '1.2.0', devices: 4 },
        { app_version: null, devices: 1 },
        { app_version: 'beta', devices: 2 },
      ],
      '1.1.0',
      '1.2.0',
    );
    expect(preview).toEqual({
      devices: 12,
      below_min_supported: 2,
      below_latest: 5,
      share_below_min_supported: 0.1667,
      share_below_latest: 0.4167,
    });
  });

  test('no devices: null shares', () => {
    expect(versionPreview([], '1.0.0', '1.0.0')).toEqual({
      devices: 0,
      below_min_supported: 0,
      below_latest: 0,
      share_below_min_supported: null,
      share_below_latest: null,
    });
  });
});

describe('cursors', () => {
  test('round trip, and refused for another list, size or shape', () => {
    const cursor = encodeCursor('flags', ['a.b']);
    expect(decodeCursor('flags', 1, cursor)).toEqual(['a.b']);
    expect(() => decodeCursor('remote:', 1, cursor)).toThrow(BadCursorError);
    expect(() => decodeCursor('flags', 2, cursor)).toThrow(BadCursorError);
    expect(() => decodeCursor('flags', 1, 'not json')).toThrow(BadCursorError);
    const bad = Buffer.from(JSON.stringify({ l: 'flags', v: [null] })).toString('base64url');
    expect(() => decodeCursor('flags', 1, bad)).toThrow(BadCursorError);
  });
});

describe('MOD-01 rule 46: admin.* writes are checked beyond their range', () => {
  const facts = {
    roleKeys: new Set(['super_admin', 'finance', 'support']),
    idleMinutes: 30,
    idleWarningMinutes: 5,
  };

  test('trusted-device roles: a non-empty list of existing role keys', () => {
    const key = 'admin.trusted_device_required_roles';
    expect(adminRuleProblem(key, ['super_admin', 'finance'], facts)).toBeNull();
    for (const bad of [[], null, 'super_admin', [1]])
      expect(adminRuleProblem(key, bad, facts)).toBe(
        'MOD-01 rule 46: a non-empty list of role keys',
      );
    expect(adminRuleProblem(key, ['finance', 'ghost', 'nobody'], facts)).toBe(
      'MOD-01 rule 46: no such role: ghost, nobody',
    );
  });

  test('allowed e-mail domains: a non-empty list of domain names', () => {
    const key = 'admin.allowed_email_domains';
    expect(adminRuleProblem(key, ['1minit.com', 'mail.example.co.uk'], facts)).toBeNull();
    for (const bad of [[], null, '1minit.com'])
      expect(adminRuleProblem(key, bad, facts)).toBe(
        'MOD-01 rule 46: a non-empty list of domain names',
      );
    expect(
      adminRuleProblem(key, ['1minit.com', 'localhost', '-bad.com', 'a@b.com', 'x..com'], facts),
    ).toBe('MOD-01 rule 46: not a domain name: localhost, -bad.com, a@b.com, x..com');
  });

  test('the idle warning stays below the idle timeout, whichever is written', () => {
    expect(adminRuleProblem('admin.session_idle_warning_minutes', 29, facts)).toBeNull();
    expect(adminRuleProblem('admin.session_idle_warning_minutes', 30, facts)).toBe(
      'MOD-01 rule 46: must stay below the idle timeout (30 minutes)',
    );
    expect(adminRuleProblem('admin.session_idle_minutes', 6, facts)).toBeNull();
    expect(adminRuleProblem('admin.session_idle_minutes', 5, facts)).toBe(
      'MOD-01 rule 46: must stay above the idle warning (5 minutes)',
    );
    expect(adminRuleProblem('admin.session_idle_minutes', null, facts)).toBe(
      'MOD-01 rule 46: the idle timeout cannot be cleared',
    );
    expect(adminRuleProblem('admin.session_idle_warning_minutes', null, facts)).toBe(
      'MOD-01 rule 46: the idle warning cannot be cleared',
    );
    // An unset counterpart leaves the range check alone in charge.
    const unset = { ...facts, idleMinutes: null, idleWarningMinutes: null };
    expect(adminRuleProblem('admin.session_idle_warning_minutes', 40, unset)).toBeNull();
    expect(adminRuleProblem('admin.session_idle_minutes', 1, unset)).toBeNull();
  });

  test('every other key is left to its range', () => {
    expect(adminRuleProblem('admin.approval_expiry_hours', 1, facts)).toBeNull();
    expect(adminRuleProblem('intro.voice_max_seconds', [], facts)).toBeNull();
  });
});

describe('P-0902 (TRX-677): a *_url key holds an https URL', () => {
  const urlKeys = Object.keys(REMOTE_CONFIG_KEYS).filter((key) => URL_KEY.test(key));

  test('the URL keys are pinned: a new one is reviewed here', () => {
    expect(urlKeys).toEqual([
      'billing.apple_refund_url',
      'billing.store_manage_url.app_store',
      'billing.store_manage_url.google_play',
      // 0258 (P-0901, TRX-676): where the app sends a member to pay on the web; null until set.
      'billing.web_app_url',
      'email.logo_url',
    ]);
    expect(URL_KEY.test('media.variant_url_ttl_seconds')).toBe(false);
    expect(URL_KEY.test('billing.web_app_url')).toBe(true);
  });

  test.each(urlKeys)('%s: an https URL and null pass; anything else is refused', (key) => {
    const spec = registrySpec(key);
    expect(urlValueProblem(key, 'https://example.com/account', spec)).toBeNull();
    expect(urlValueProblem(key, null, spec)).toBeNull();
    for (const bad of [
      'http://example.com',
      'javascript:alert(1)',
      '/relative/path',
      'https://user:secret@example.com',
      'https://',
      'not a url',
      `https://example.com/${'a'.repeat(2048)}`,
      42,
      { url: 'https://example.com' },
    ]) {
      expect({ key, bad, problem: urlValueProblem(key, bad, spec) }).toEqual({
        key,
        bad,
        problem: 'An https URL (https://host/...)',
      });
    }
  });

  test('"" only for a key the migrations seed empty (seededEmpty), today email.logo_url', () => {
    const seededEmpty = urlKeys.filter((key) => registrySpec(key)?.seededEmpty);
    expect(seededEmpty).toEqual(['email.logo_url']);
    expect(urlValueProblem('email.logo_url', '', registrySpec('email.logo_url'))).toBeNull();
    expect(
      urlValueProblem('billing.apple_refund_url', '', registrySpec('billing.apple_refund_url')),
    ).toBe('An https URL (https://host/...)');
  });

  test('every other key is not checked', () => {
    expect(
      urlValueProblem('intro.window_hours', 'http://x', registrySpec('intro.window_hours')),
    ).toBeNull();
  });
});
