import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ALERT_PREFIX,
  browserLabel,
  SIGN_IN_LOG_PAGE_SIZE,
  failureText,
  isNetworkText,
  networkOf,
  periodText,
  placeOf,
  readAlertPrefix,
  readSearchText,
  signInLogCaption,
  signInLogQuery,
  signInLogSearch,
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

  it('takes the name the API sends first (GAP-MOD01-66)', () => {
    expect(
      whoText({ admin_id: ADMIN, admin_display_name: 'Bola A.', failure_reason: null }, names),
    ).toEqual({ name: 'Bola A.', known: true });
    expect(
      whoText({ admin_id: ADMIN, admin_display_name: null, failure_reason: null }, names),
    ).toEqual({ name: 'Bola Admin', known: true });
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

const OTHER = '00000000-0000-4000-8000-0000000000a2';
const THIRD = '00000000-0000-4000-8000-0000000000a3';

describe('signInLogSearch', () => {
  it('keeps the known filters, leaving out the defaults', () => {
    expect(
      signInLogSearch({ q: '  bola ', result: 'failed', period: '7d', step: 'mfa', other: 'x' }),
    ).toEqual({ q: 'bola', result: 'failed', period: '7d', step: 'mfa' });
    expect(signInLogSearch({ result: 'success', period: 'any' })).toEqual({
      result: 'success',
      period: 'any',
    });
    expect(signInLogSearch({ q: '', result: 'all', period: '24h', step: 'root' })).toEqual({});
    expect(signInLogSearch({ q: 7, result: true, period: '1y' })).toEqual({});
  });

  it('cuts a long search text', () => {
    expect(signInLogSearch({ q: 'a'.repeat(300) }).q).toHaveLength(100);
  });
});

describe('isNetworkText', () => {
  it('takes addresses and CIDR blocks of either family', () => {
    for (const text of [
      '102.89.34.17',
      '102.89.34.0/24',
      '0.0.0.0/0',
      '2001:db8::1',
      '2001:db8::/48',
      '::1',
      '::ffff:102.89.34.17',
      '::/0',
      ' 10.0.0.0/8 ',
    ]) {
      expect(isNetworkText(text)).toBe(true);
    }
  });

  it('refuses names, bad numbers, bad prefixes and zones', () => {
    for (const text of [
      'bola',
      '102.89.34',
      '300.1.1.1',
      '01.2.3.4',
      '102.89.34.0/33',
      '102.89.34.0/',
      '102.89.34.0/024',
      '2001:db8::/129',
      '1::2::3',
      'fe80::1%en0',
      '::ffff:300.1.1.1',
      '1.2.3.4/8/8',
    ]) {
      expect(isNetworkText(text)).toBe(false);
    }
  });
});

describe('readSearchText', () => {
  const names = new Map([
    [ADMIN, 'Bola Admin'],
    [OTHER, 'Kemi Admin'],
    [THIRD, 'Bola'],
  ]);

  it('is nothing for no text', () => {
    expect(readSearchText(undefined, names)).toEqual({ kind: 'none' });
    expect(readSearchText('  ', names)).toEqual({ kind: 'none' });
  });

  it('is a network when the text is one', () => {
    expect(readSearchText('102.89.34.0/24', names)).toEqual({
      kind: 'network',
      network: '102.89.34.0/24',
    });
  });

  it('is the one admin whose name holds the text, in any case', () => {
    expect(readSearchText('kemi', names)).toEqual({
      kind: 'admin',
      adminId: OTHER,
      name: 'Kemi Admin',
    });
  });

  it('prefers the one exact name over names that only contain it', () => {
    expect(readSearchText('BOLA', names)).toEqual({ kind: 'admin', adminId: THIRD, name: 'Bola' });
  });

  it('lists several matches, by name, and says when nothing matches', () => {
    expect(readSearchText('admin', names)).toEqual({
      kind: 'several',
      matches: [
        { id: ADMIN, name: 'Bola Admin' },
        { id: OTHER, name: 'Kemi Admin' },
      ],
    });
    expect(readSearchText('tobi', names)).toEqual({ kind: 'no_match' });
  });

  it('keeps two admins of one exact name apart', () => {
    const twins = new Map([
      [ADMIN, 'Ada'],
      [OTHER, 'Ada'],
    ]);
    expect(readSearchText('ada', twins).kind).toBe('several');
  });
});

describe('signInLogQuery', () => {
  const range = { from: new Date('2026-12-11T10:00:00Z'), to: new Date('2026-12-12T10:00:00Z') };

  it('sends only the page size and order with no filter', () => {
    expect(signInLogQuery({}, { kind: 'none' }, undefined)).toEqual({
      limit: SIGN_IN_LOG_PAGE_SIZE,
      sort: 'created_at:desc',
    });
  });

  it('maps each filter to its query parameter', () => {
    expect(
      signInLogQuery(
        { result: 'failed', step: 'invite' },
        { kind: 'admin', adminId: ADMIN, name: 'Bola Admin' },
        range,
        'c1',
      ),
    ).toEqual({
      limit: SIGN_IN_LOG_PAGE_SIZE,
      sort: 'created_at:desc',
      success: 'false',
      step: 'invite',
      from: '2026-12-11T10:00:00.000Z',
      to: '2026-12-12T10:00:00.000Z',
      admin_id: ADMIN,
      cursor: 'c1',
    });
    expect(
      signInLogQuery({ result: 'success' }, { kind: 'network', network: '10.0.0.0/8' }, undefined),
    ).toMatchObject({ success: 'true', network: '10.0.0.0/8' });
  });

  it('sends no admin or network for a search it cannot resolve', () => {
    const query = signInLogQuery({ q: 'admin' }, { kind: 'several', matches: [] }, undefined);
    expect(query).not.toHaveProperty('admin_id');
    expect(query).not.toHaveProperty('network');
  });
});

describe('periodText and signInLogCaption', () => {
  it('names each period', () => {
    expect(periodText('24h')).toBe('Last 24 hours');
    expect(periodText('today')).toBe('Today');
    expect(periodText('7d')).toBe('7 days');
    expect(periodText('30d')).toBe('30 days');
    expect(periodText('any')).toBe('Any time');
  });

  it('reads as the board words it', () => {
    expect(signInLogCaption({ result: 'failed' }, { kind: 'none' }, 3)).toBe(
      'Last 24 hours · 3 attempts shown · failed only · newest first',
    );
    expect(signInLogCaption({ period: 'today' }, { kind: 'none' }, 1)).toBe(
      'Today · 1 attempt shown · newest first',
    );
  });

  it('names the result, step, admin or network searched for', () => {
    expect(
      signInLogCaption(
        { period: 'any', result: 'success', step: 'mfa' },
        { kind: 'admin', adminId: ADMIN, name: 'Bola Admin' },
        2,
      ),
    ).toBe(
      'Any time · 2 attempts shown · successful only · Second factor step · Bola Admin · newest first',
    );
    expect(signInLogCaption({}, { kind: 'network', network: '10.0.0.0/8' }, 5)).toBe(
      'Last 24 hours · 5 attempts shown · 10.0.0.0/8 · newest first',
    );
  });
});
