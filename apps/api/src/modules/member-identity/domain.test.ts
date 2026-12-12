import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  cityFromEdge,
  DEVICE_TEXT_MAX,
  deviceDetails,
  deviceText,
  fingerprintHash,
  INTEGRITY_VERDICTS,
  integrityAllows,
} from './domain/device';
import {
  canResendOn,
  codeExpiry,
  destinationHash,
  destinationHint,
  destinationKind,
  generateOtpCode,
  isOtpCodeShape,
  normaliseDestination,
  OTP_CODE_LENGTH,
  OTP_MAX_SENDS,
  OTP_MAX_TTL_MINUTES,
  verifyPolicyKey,
  type OtpChannel,
} from './domain/otp';
import { MEMBER_PASSWORD_MAX_LENGTH, memberPasswordProblem } from './domain/password-rule';

// MOD-03-API-01 domain rules: codes (rules 6 and 7), the password rule (rule 5) and the device
// fingerprint and integrity verdict (rule 10). Pure functions, no I/O.

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const PHONE_CHANNELS: OtpChannel[] = ['sms', 'whatsapp', 'voice'];

describe('one-time code (rule 6)', () => {
  test('a code is six digits, drawn below 10^6, leading zeros kept', () => {
    const bounds: number[] = [];
    const draw = (value: number) => (max: number) => {
      bounds.push(max);
      return value;
    };
    expect(generateOtpCode(draw(0))).toBe('000000');
    expect(generateOtpCode(draw(42))).toBe('000042');
    expect(generateOtpCode(draw(999_999))).toBe('999999');
    expect(bounds).toEqual([1_000_000, 1_000_000, 1_000_000]);
    expect(OTP_CODE_LENGTH).toBe(6);
  });

  test('the default draw gives a six-digit code', () => {
    for (let i = 0; i < 50; i += 1) expect(generateOtpCode()).toMatch(/^[0-9]{6}$/);
  });

  test('only six ASCII digits have the shape of a code', () => {
    expect(isOtpCodeShape('012345')).toBe(true);
    for (const bad of [
      '',
      '12345',
      '1234567',
      '12345a',
      ' 123456',
      '123456 ',
      '١٢٣٤٥٦',
      '12 345',
    ]) {
      expect(isOtpCodeShape(bad)).toBe(false);
    }
  });
});

describe('channels and policies (rule 7)', () => {
  test('e-mail goes to an address; SMS, WhatsApp and voice to a number', () => {
    expect(destinationKind('email')).toBe('email');
    for (const channel of PHONE_CHANNELS) expect(destinationKind(channel)).toBe('phone');
  });

  test('wrong codes count on otp.verify.sms by phone and otp.verify.email by e-mail', () => {
    for (const channel of PHONE_CHANNELS) expect(verifyPolicyKey(channel)).toBe('otp.verify.sms');
    expect(verifyPolicyKey('email')).toBe('otp.verify.email');
  });
});

describe('destinations', () => {
  test('an address is trimmed and lower-cased; a number loses spaces, dashes and brackets', () => {
    expect(normaliseDestination('email', '  Ada.Lovelace@Example.COM ')).toBe(
      'ada.lovelace@example.com',
    );
    expect(normaliseDestination('sms', ' +234 (803) 123-4567 ')).toBe('+2348031234567');
    // A number is not lower-cased and an address keeps its inner characters.
    expect(normaliseDestination('email', 'a-b (c)@x.io')).toBe('a-b (c)@x.io');
  });

  test('the hash is the sha256 hex of the normalised value, equal across spacing and case', () => {
    const hash = destinationHash('email', 'ada@example.com');
    expect(hash).toBe(sha256('ada@example.com'));
    expect(destinationHash('email', '  ADA@Example.com')).toBe(hash);
    const phone = destinationHash('sms', '+2348031234567');
    expect(phone).toBe(sha256('+2348031234567'));
    expect(destinationHash('whatsapp', '+234 803-123-4567')).toBe(phone);
    expect(destinationHash('voice', '+234 (803) 1234567')).toBe(phone);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  test('hints show the first letter and domain of an address, the last four digits of a number', () => {
    expect(destinationHint('email', ' Ada@Example.com')).toBe('a•••@example.com');
    expect(destinationHint('email', 'no-at-sign')).toBe('n•••@');
    expect(destinationHint('sms', '+234 803 123 4321')).toBe('•••• 4321');
    expect(destinationHint('voice', '12')).toBe('•••• 12');
  });
});

describe('expiry and resend', () => {
  const created = new Date('2026-12-09T10:00:00Z');
  const at = (seconds: number) => new Date(created.getTime() + seconds * 1000);

  test('a code lives ttl minutes after sending, never past created_at + 10 minutes', () => {
    expect(OTP_MAX_TTL_MINUTES).toBe(10);
    expect(codeExpiry(created, created, 10)).toEqual(at(600));
    expect(codeExpiry(created, created, 5)).toEqual(at(300));
    expect(codeExpiry(created, at(240), 5)).toEqual(at(540));
    expect(codeExpiry(created, at(240), 10)).toEqual(at(600));
    expect(codeExpiry(created, at(60), 30)).toEqual(at(600));
  });

  test('a challenge carries another send only with sends left', () => {
    expect(OTP_MAX_SENDS).toBe(5);
    expect(canResendOn({ createdAt: created, sends: 4 }, at(60), 60)).toBe(true);
    expect(canResendOn({ createdAt: created, sends: 5 }, at(60), 60)).toBe(false);
    expect(canResendOn({ createdAt: created, sends: 6 }, at(60), 60)).toBe(false);
  });

  test('and only when a new code would still have resendSeconds to live', () => {
    const challenge = { createdAt: created, sends: 1 };
    // 600 s of life; at 539 s, 61 s remain (> 60); at 540 s exactly 60 remain (not more).
    expect(canResendOn(challenge, at(539), 60)).toBe(true);
    expect(canResendOn(challenge, at(540), 60)).toBe(false);
    expect(canResendOn(challenge, at(600), 60)).toBe(false);
    expect(canResendOn(challenge, at(700), 0)).toBe(false);
    expect(canResendOn(challenge, at(599), 0)).toBe(true);
  });
});

describe('member password rule (rule 5)', () => {
  test('shorter than the minimum is too_short, the minimum itself passes', () => {
    expect(memberPasswordProblem('1234567', 8)).toBe('too_short');
    expect(memberPasswordProblem('12345678', 8)).toBeNull();
    expect(memberPasswordProblem('', 1)).toBe('too_short');
  });

  test('longer than 128 code points is too_long, 128 passes', () => {
    expect(MEMBER_PASSWORD_MAX_LENGTH).toBe(128);
    expect(memberPasswordProblem('a'.repeat(128), 8)).toBeNull();
    expect(memberPasswordProblem('a'.repeat(129), 8)).toBe('too_long');
  });

  test('length is counted in code points, not UTF-16 units', () => {
    const emoji = '😀'; // two UTF-16 units, one code point
    expect(emoji.length).toBe(2);
    expect(memberPasswordProblem(emoji.repeat(4), 8)).toBe('too_short');
    expect(memberPasswordProblem(emoji.repeat(8), 8)).toBeNull();
    expect(memberPasswordProblem(emoji.repeat(128), 8)).toBeNull();
    expect(memberPasswordProblem(emoji.repeat(129), 8)).toBe('too_long');
  });

  test('length is measured in NFC', () => {
    const decomposed = 'é'; // é as two code points, one in NFC
    expect([...decomposed].length).toBe(2);
    expect(memberPasswordProblem(decomposed.repeat(4), 8)).toBe('too_short');
    expect(memberPasswordProblem(decomposed.repeat(8), 8)).toBeNull();
    expect(memberPasswordProblem(decomposed.repeat(128), 8)).toBeNull();
    expect(memberPasswordProblem(decomposed.repeat(129), 8)).toBe('too_long');
  });
});

describe('device (rule 10)', () => {
  test('a well-formed install identifier hashes to a stable sha256 hex', () => {
    const id = 'install-0123456789abcdef';
    expect(fingerprintHash(id)).toBe(sha256(id));
    expect(fingerprintHash(id)).toBe(fingerprintHash(id));
    expect(fingerprintHash('a'.repeat(8))).toBe(sha256('a'.repeat(8)));
    expect(fingerprintHash('~'.repeat(128))).toBe(sha256('~'.repeat(128)));
  });

  test('anything that cannot be an identifier gives null', () => {
    expect(fingerprintHash(undefined)).toBeNull();
    expect(fingerprintHash(null)).toBeNull();
    expect(fingerprintHash('')).toBeNull();
    expect(fingerprintHash('a'.repeat(7))).toBeNull();
    expect(fingerprintHash('a'.repeat(129))).toBeNull();
    expect(fingerprintHash('has space1')).toBeNull();
    expect(fingerprintHash('tab\there1')).toBeNull();
    expect(fingerprintHash('newline\n12')).toBeNull();
    expect(fingerprintHash('ünicode-id')).toBeNull();
  });

  test('only a failed verdict refuses', () => {
    expect(INTEGRITY_VERDICTS).toEqual([
      'meets_strong',
      'meets_device',
      'meets_basic',
      'failed',
      'unavailable',
    ]);
    const allowed = INTEGRITY_VERDICTS.filter((verdict) => integrityAllows(verdict));
    expect(allowed).toEqual(['meets_strong', 'meets_device', 'meets_basic', 'unavailable']);
    expect(integrityAllows('failed')).toBe(false);
  });
});

describe('device details: display only, cleaned before they are stored (TRX-182)', () => {
  test('trims, joins white space and keeps an ordinary name as it is', () => {
    expect(deviceText('  Tecno   Spark 10 ', 60)).toBe('Tecno Spark 10');
    expect(deviceText('iPhone 15 Pro', 60)).toBe('iPhone 15 Pro');
    expect(deviceText('Lagos', 80)).toBe('Lagos');
  });

  test('control, format and markup characters never reach the copy', () => {
    // A line break, an escape, a bidirectional override, a zero-width space, braces and tags.
    expect(deviceText('Pixel\n8\u001b[31m', 60)).toBe('Pixel 8 [31m');
    expect(deviceText('evil\u202ePhone', 60)).toBe('evil Phone');
    expect(deviceText('Zero\u200bWidth', 60)).toBe('Zero Width');
    expect(deviceText('{city} in {device}', 60)).toBe('city in device');
    expect(deviceText('<a href=x>Phone</a>', 60)).toBe('a href=x Phone /a');
  });

  test('decomposed input is composed (NFC) before it is stored', () => {
    // "São" as S, a, a combining tilde, o: stored as the single precomposed letter.
    const decomposed = 'Sa\u0303o Paulo';
    expect(decomposed).toHaveLength(10);
    expect(deviceText(decomposed, 80)).toBe('S\u00e3o Paulo');
    expect(deviceText(decomposed, 80)).toHaveLength(9);
  });

  test('nothing left, or not a string, is null', () => {
    expect(deviceText('   ', 60)).toBeNull();
    expect(deviceText('\u0000\u202e{}', 60)).toBeNull();
    expect(deviceText(undefined, 60)).toBeNull();
    expect(deviceText(42, 60)).toBeNull();
  });

  test('a long value is cut to its cap, never half a character pair', () => {
    expect(deviceText('x'.repeat(100), DEVICE_TEXT_MAX.model)).toBe('x'.repeat(60));
    const emoji = '📱'.repeat(30);
    const cut = deviceText(emoji, 20)!;
    expect([...cut]).toHaveLength(20);
    expect(cut).toBe('📱'.repeat(20));
    // A cut that ends on a space is trimmed.
    expect(deviceText(`${'a'.repeat(19)} b`, 20)).toBe('a'.repeat(19));
  });

  test("the edge city: absent is null; Cloudflare's UTF-8 bytes are decoded back", () => {
    expect(cityFromEdge(undefined)).toBeNull();
    expect(cityFromEdge(null)).toBeNull();
    expect(cityFromEdge('Abuja')).toBe('Abuja');
    const asBytes = Buffer.from('São Paulo', 'utf8').toString('latin1');
    expect(cityFromEdge(asBytes)).toBe('São Paulo');
    // Latin-1 text that is not UTF-8 is kept as it came.
    expect(cityFromEdge('Bogot\u00e1')).toBe('Bogotá');
    expect(cityFromEdge(`${'y'.repeat(200)}`)).toBe('y'.repeat(DEVICE_TEXT_MAX.city));
  });

  test('deviceDetails cleans what the client and the edge sent', () => {
    expect(deviceDetails({ model: ' Tecno Spark 10 ', os_version: 'Android 13' }, 'Abuja')).toEqual(
      { model: 'Tecno Spark 10', osVersion: 'Android 13', city: 'Abuja' },
    );
    expect(deviceDetails(undefined, undefined)).toEqual({
      model: null,
      osVersion: null,
      city: null,
    });
  });
});
