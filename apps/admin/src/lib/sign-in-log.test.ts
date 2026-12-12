import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ALERT_PREFIX,
  browserLabel,
  failureText,
  networkOf,
  placeOf,
  readAlertPrefix,
  stepText,
  whoText,
} from './sign-in-log';

const ADMIN = '00000000-0000-4000-8000-0000000000a1';

describe('networkOf', () => {
  it('cuts an IPv4 address to its /24 by default', () => {
    expect(networkOf('102.89.34.17')).toBe('102.89.34.0/24');
    expect(networkOf(' 10.0.0.255 ')).toBe('10.0.0.0/24');
  });

  it('cuts an IPv6 address to its /48 by default, written short', () => {
    expect(networkOf('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1::/48');
    expect(networkOf('2001:0DB8:abcd:12::1')).toBe('2001:db8:abcd::/48');
    expect(networkOf('fe80::1%en0')).toBe('fe80::/48');
    expect(networkOf('::1')).toBe('::/48');
  });

  it('counts an IPv4 address written as IPv6 as IPv4', () => {
    expect(networkOf('::ffff:102.89.34.17')).toBe('102.89.34.0/24');
  });

  it('follows the configured prefix lengths', () => {
    expect(networkOf('102.89.34.17', { v4: 16, v6: 48 })).toBe('102.89.0.0/16');
    expect(networkOf('102.89.34.17', { v4: 32, v6: 48 })).toBe('102.89.34.17/32');
    expect(networkOf('102.89.34.17', { v4: 20, v6: 48 })).toBe('102.89.32.0/20');
    expect(networkOf('2001:db8:abcd:1234::1', { v4: 24, v6: 56 })).toBe('2001:db8:abcd:1200::/56');
    expect(networkOf('2001:db8:abcd:1234:1:2:3:4', { v4: 24, v6: 128 })).toBe(
      '2001:db8:abcd:1234:1:2:3:4/128',
    );
    expect(networkOf('1:0:0:2:0:0:0:3', { v4: 24, v6: 128 })).toBe('1:0:0:2::3/128');
    expect(networkOf('1:2:3:4:5:6:7:0', { v4: 24, v6: 128 })).toBe('1:2:3:4:5:6:7:0/128');
  });

  it('is null with no address', () => {
    expect(networkOf(null)).toBeNull();
    expect(networkOf(undefined)).toBeNull();
    expect(networkOf('  ')).toBeNull();
  });

  it('is null for text that is not an address', () => {
    expect(networkOf('not an ip')).toBeNull();
    expect(networkOf('300.1.1.1')).toBeNull();
    expect(networkOf('1.2.3')).toBeNull();
    expect(networkOf('1:2:3')).toBeNull();
    expect(networkOf('1::2::3')).toBeNull();
    expect(networkOf('1:2:3:4:5:6:7:8::')).toBeNull();
    expect(networkOf('12345::')).toBeNull();
  });
});

describe('readAlertPrefix', () => {
  it('reads the remote-config value as the API does', () => {
    expect(readAlertPrefix({ v4: 16, v6: 64 })).toEqual({ v4: 16, v6: 64 });
  });

  it('keeps the seeded value for anything else', () => {
    expect(readAlertPrefix(null)).toEqual(DEFAULT_ALERT_PREFIX);
    expect(readAlertPrefix([24, 48])).toEqual(DEFAULT_ALERT_PREFIX);
    expect(readAlertPrefix({ v4: 33, v6: 48 })).toEqual(DEFAULT_ALERT_PREFIX);
    expect(readAlertPrefix({ v4: 24, v6: 0 })).toEqual(DEFAULT_ALERT_PREFIX);
    expect(readAlertPrefix({ v4: 16, v6: 0 })).toEqual(DEFAULT_ALERT_PREFIX);
    expect(readAlertPrefix({ v4: 24.5, v6: 48 })).toEqual(DEFAULT_ALERT_PREFIX);
  });
});

describe('browserLabel', () => {
  it('names a browser and system the console knows', () => {
    expect(
      browserLabel(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('Safari · iPhone');
    expect(
      browserLabel(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      ),
    ).toBe('Chrome · macOS');
  });

  it('names a tool by its product', () => {
    expect(browserLabel('curl/8.4.0')).toBe('curl');
    expect(browserLabel('python-requests/2.31.0')).toBe('python-requests');
  });

  it('cuts other text to 40 characters', () => {
    expect(browserLabel('Mozilla/5.0 (compatible; SomeBot)')).toBe(
      'Mozilla/5.0 (compatible; SomeBot)',
    );
    const long = 'A strange client that says a great deal about itself and more';
    expect(browserLabel(long)).toBe(`${long.slice(0, 39)}…`);
    expect(browserLabel('short')).toBe('short');
  });

  it('is a dash with no text', () => {
    expect(browserLabel(null)).toBe('—');
    expect(browserLabel(undefined)).toBe('—');
    expect(browserLabel('   ')).toBe('—');
  });
});

describe('failureText', () => {
  it('gives the board words for a wrong password or unknown e-mail', () => {
    expect(failureText('wrong_password')).toEqual({ text: 'Wrong email or password', known: true });
    expect(failureText('unknown_email')).toEqual({ text: 'Wrong email or password', known: true });
  });

  it('has words for every code the API writes', () => {
    const codes = [
      'wrong_totp',
      'wrong_recovery_code',
      'wrong_passkey',
      'passkey_sign_count',
      'passkey_no_challenge',
      'pending_ended',
      'ip_not_allowed',
      'locked',
      'suspended',
      'mfa_enrolment_required',
      'no_factor',
      'idle_setting_missing',
      'field_encryption',
      'invite_invalid',
    ];
    for (const code of codes) {
      const reason = failureText(code);
      expect(reason.known).toBe(true);
      expect(reason.text).not.toBe(code);
    }
    expect(failureText('suspended').text).toBe('Suspended');
    expect(failureText('wrong_totp').text).toBe('Wrong or already used code');
  });

  it('shows an unknown code as written, and a dash with none', () => {
    expect(failureText('brand_new_reason')).toEqual({ text: 'brand_new_reason', known: false });
    expect(failureText(null)).toEqual({ text: '—', known: true });
    expect(failureText(undefined)).toEqual({ text: '—', known: true });
  });
});

describe('whoText', () => {
  const names = new Map([[ADMIN, 'Bola Admin']]);

  it('is the name when the console knows it', () => {
    expect(whoText({ admin_id: ADMIN, failure_reason: null }, names)).toEqual({
      name: 'Bola Admin',
      known: true,
    });
  });

  it('is "An admin" when it does not', () => {
    expect(whoText({ admin_id: ADMIN, failure_reason: null }, new Map())).toEqual({
      name: 'An admin',
      known: false,
    });
  });

  it('says an e-mail matched nobody, or that no admin is known', () => {
    expect(whoText({ admin_id: null, failure_reason: 'unknown_email' }, names)).toEqual({
      name: 'Unknown email',
      known: false,
    });
    expect(whoText({ admin_id: null, failure_reason: 'ip_not_allowed' }, names)).toEqual({
      name: 'Unknown admin',
      known: false,
    });
  });
});

describe('stepText and placeOf', () => {
  it('names each step', () => {
    expect(stepText('password')).toBe('Password');
    expect(stepText('mfa')).toBe('Second factor');
    expect(stepText('invite')).toBe('Invite');
  });

  it('joins the city and country that are known', () => {
    expect(placeOf({ ip_city: 'Lagos', ip_country: 'NG' })).toBe('Lagos, NG');
    expect(placeOf({ ip_city: null, ip_country: 'NG' })).toBe('NG');
    expect(placeOf({ ip_city: null, ip_country: null })).toBe('');
  });
});
