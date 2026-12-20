import { describe, expect, test } from 'bun:test';
import {
  ageOn,
  identifierQuery,
  isContactShaped,
  maskedMember,
  maskedQuery,
  maskEmailOf,
  maskIp,
  maskName,
  maskPhoneOf,
  maskUserAgent,
} from './masking';

// MOD-05 rule 3 (masks) and rule 4 (exact identifier search). Synthetic values only.

describe('maskEmailOf', () => {
  test("the plan's form: first letter, *** , first letter of the domain, its last label", () => {
    expect(maskEmailOf('ada@gmail.com')).toBe('a***@g***.com');
    expect(maskEmailOf('  Ada.Obi@Example.CO.uk ')).toBe('a***@e***.uk');
  });
  test('a one-letter local part is masked whole; a dotless domain shows nothing', () => {
    expect(maskEmailOf('a@example.test')).toBe('*@e***.test');
    expect(maskEmailOf('ada@localhost')).toBe('a***@***');
  });
  test('not an address: ***', () => {
    expect(maskEmailOf('not-an-address')).toBe('***');
  });
});

describe('maskPhoneOf', () => {
  test("the plan's form with the dial code: +234 *** *** 0123", () => {
    expect(maskPhoneOf('+2348030000123', '+234')).toBe('+234 *** *** 0123');
  });
  test('without a matching dial code the code is masked too', () => {
    expect(maskPhoneOf('+2348030000123')).toBe('+*** *** *** 0123');
    expect(maskPhoneOf('+2348030000123', '+44')).toBe('+*** *** *** 0123');
  });
  test("a short number keeps the list's two digits; a malformed one shows nothing", () => {
    expect(maskPhoneOf('+2341234567', '+234')).toBe('+234***67');
    expect(maskPhoneOf('08030000123')).toBe('***');
    expect(maskPhoneOf('+12')).toBe('***');
  });
});

describe('ageOn', () => {
  const on = (iso: string) => new Date(`${iso}T12:00:00Z`);
  test('whole years, the birthday counted on the day', () => {
    expect(ageOn('1995-06-15', on('2026-06-14'))).toBe(30);
    expect(ageOn('1995-06-15', on('2026-06-15'))).toBe(31);
    expect(ageOn('1995-06-15', on('2026-12-31'))).toBe(31);
  });
  test('29 February counts from 1 March in other years', () => {
    expect(ageOn('2000-02-29', on('2026-02-28'))).toBe(25);
    expect(ageOn('2000-02-29', on('2026-03-01'))).toBe(26);
  });
  test('no date, a malformed one, an impossible one or a future one: null', () => {
    expect(ageOn(null, on('2026-01-01'))).toBeNull();
    expect(ageOn(undefined, on('2026-01-01'))).toBeNull();
    expect(ageOn('15/06/1995', on('2026-01-01'))).toBeNull();
    expect(ageOn('1995-02-30', on('2026-01-01'))).toBeNull();
    expect(ageOn('2030-01-01', on('2026-01-01'))).toBeNull();
  });
});

describe('maskName (provisional, GAP-MOD05-07)', () => {
  test('first letter and ***; none is null', () => {
    expect(maskName('Adaeze')).toBe('A***');
    expect(maskName('  émeka ')).toBe('é***');
    expect(maskName('')).toBeNull();
    expect(maskName('   ')).toBeNull();
    expect(maskName(null)).toBeNull();
    expect(maskName(undefined)).toBeNull();
  });
});

describe('maskIp (provisional, GAP-MOD05-07)', () => {
  test('IPv4 keeps two octets', () => {
    expect(maskIp('102.89.34.7')).toBe('102.89.*.*');
    expect(maskIp('102.89.34.7/32')).toBe('102.89.*.*');
    expect(maskIp('::ffff:102.89.34.7')).toBe('102.89.*.*');
  });
  test('IPv6 keeps three groups, compressed forms expanded', () => {
    expect(maskIp('2001:0db8:85a3:0000:0000:8a2e:0370:7334')).toBe('2001:db8:85a3:*');
    expect(maskIp('2001:db8::1')).toBe('2001:db8:0:*');
    expect(maskIp('::1')).toBe('0:0:0:*');
    expect(maskIp('FE80::1')).toBe('fe80:0:0:*');
  });
  test('invalid is ***; none is null', () => {
    expect(maskIp('not-an-ip')).toBe('***');
    expect(maskIp('999.1.1.1')).toBe('***');
    expect(maskIp('')).toBe('***');
    expect(maskIp(null)).toBeNull();
    expect(maskIp(undefined)).toBeNull();
  });
});

describe('maskUserAgent (provisional, GAP-MOD05-07)', () => {
  const ANDROID_CHROME =
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
  const IPHONE_SAFARI =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
  const WINDOWS_EDGE =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';
  test('browser family and system only', () => {
    expect(maskUserAgent(ANDROID_CHROME)).toBe('Chrome on Android');
    expect(maskUserAgent(IPHONE_SAFARI)).toBe('Safari on iPhone');
    expect(maskUserAgent(WINDOWS_EDGE)).toBe('Edge on Windows');
    expect(
      maskUserAgent('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0'),
    ).toBe('Firefox on Linux');
  });
  test('one part, neither, or none at all', () => {
    expect(maskUserAgent('okhttp/4.12.0 (Android)')).toBe('Android');
    expect(maskUserAgent('curl/8.6.0')).toBe('Unknown');
    expect(maskUserAgent('   ')).toBeNull();
    expect(maskUserAgent(null)).toBeNull();
    expect(maskUserAgent(undefined)).toBeNull();
  });
  test('never any part of the text itself', () => {
    expect(maskUserAgent(ANDROID_CHROME)).not.toContain('Pixel');
    expect(maskUserAgent(ANDROID_CHROME)).not.toContain('131');
  });
});

describe('maskedMember', () => {
  test('every personal field masked; age for the birth date', () => {
    expect(
      maskedMember(
        {
          email: 'ada@gmail.com',
          phone: '+2348030000123',
          phoneDialCode: '+234',
          birthDate: '1995-06-15',
          firstName: 'Adaeze',
          lastName: 'Okafor',
        },
        new Date('2026-12-12T00:00:00Z'),
      ),
    ).toEqual({
      email: 'a***@g***.com',
      phone: '+234 *** *** 0123',
      age: 31,
      first_name: 'A***',
      last_name: 'O***',
    });
  });
  test('missing fields stay null', () => {
    expect(
      maskedMember(
        { email: null, phone: null, birthDate: null, firstName: null, lastName: null },
        new Date('2026-12-12T00:00:00Z'),
      ),
    ).toEqual({ email: null, phone: null, age: null, first_name: null, last_name: null });
  });
});

describe('identifierQuery and maskedQuery (rule 4)', () => {
  test('a full address is an email identifier, lower-cased', () => {
    expect(identifierQuery(' Ada@Gmail.com ')).toEqual({ kind: 'email', value: 'ada@gmail.com' });
  });
  test('a full E.164 number is a phone identifier, separators removed', () => {
    expect(identifierQuery('+234 803 000 0123')).toEqual({
      kind: 'phone',
      value: '+2348030000123',
    });
    expect(identifierQuery('+234-803-000-0123')).toEqual({
      kind: 'phone',
      value: '+2348030000123',
    });
  });
  test('a partial email or phone is null, so it searches nothing', () => {
    expect(identifierQuery('ada@')).toBeNull();
    expect(identifierQuery('@gmail.com')).toBeNull();
    expect(identifierQuery('ada@gmail')).toBeNull();
    expect(identifierQuery('+234803')).toBeNull();
    expect(identifierQuery('8030000123')).toBeNull();
    expect(identifierQuery('08030000123')).toBeNull();
    expect(identifierQuery('ada')).toBeNull();
    expect(identifierQuery('')).toBeNull();
    expect(identifierQuery('%@%')).toBeNull();
  });
  test('GAP-MOD05-18: contact-shaped (never from a URL): any @, a leading +, nine digits or more, a full identifier; never a nickname or an id', () => {
    for (const q of [
      'ada@gmail.com',
      'ada@',
      '@gmail.com',
      ' +234 803 000 0123 ',
      '+234803',
      '+',
      '08030000123',
      '0803 000 0123',
      '(0803) 000-0123',
      '234803000012',
      'tel 08030000123',
      'call 0803-000-0123 please',
    ]) {
      expect({ q, shaped: isContactShaped(q) }).toEqual({ q, shaped: true });
    }
    // A member id is checked before the digit rule: one of digits only, or its last 8, is an id.
    for (const q of [
      'ada',
      'Ada Lovelace',
      'a1b2c3d4',
      '12345678',
      'ada2024',
      '0803',
      '12345678-1234-7234-8234-123456789012',
      '0191a2b3-c4d5-7e6f-8a9b-0c1d2e3f4a5b',
    ]) {
      expect({ q, shaped: isContactShaped(q) }).toEqual({ q, shaped: false });
    }
  });
  test('the audit form is masked; anything else is ***', () => {
    expect(maskedQuery('Ada@Gmail.com')).toBe('a***@g***.com');
    expect(maskedQuery('+234 803 000 0123', '+234')).toBe('+234 *** *** 0123');
    expect(maskedQuery('ada@')).toBe('***');
    expect(maskedQuery('+234803')).toBe('***');
  });
});
