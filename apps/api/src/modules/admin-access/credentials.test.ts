import { describe, expect, test } from 'bun:test';
import { passwordProblem } from './domain/password-policy';
import {
  looksLikeRecoveryCode,
  newRecoveryCodes,
  normaliseRecoveryCode,
  RECOVERY_CODES_PER_BATCH,
  recoveryCodeDigest,
} from './domain/recovery-codes';
import {
  base32Decode,
  base32Encode,
  generateTotpSecret,
  matchTotp,
  totpCode,
  totpStep,
  totpUri,
} from './domain/totp';

describe('admin password rules (rule 17)', () => {
  const context = { minLength: 12, email: 'ada.okafor@staff.example' };

  test.each([
    ['short', 'elevenchars', 'too_short'],
    ['the minimum', 'twelve chars', null],
    ['the maximum', 'x'.repeat(128), null],
    ['over the maximum', 'x'.repeat(129), 'too_long'],
    ['the brand word', 'my 1MINIT password', 'not_allowed'],
    ['the e-mail local part', 'hello ADA.OKAFOR 2026', 'not_allowed'],
  ])('%s', (_name, password, expected) => {
    expect(passwordProblem(password, context)).toBe(expected as never);
  });

  test('length is counted in characters, not UTF-16 units', () => {
    expect(passwordProblem('🔒'.repeat(12), context)).toBeNull();
    expect(passwordProblem('🔒'.repeat(11), context)).toBe('too_short');
  });

  test('a very short local part is not matched', () => {
    expect(
      passwordProblem('a long passphrase', { minLength: 12, email: 'al@staff.example' }),
    ).toBeNull();
  });

  test('the minimum follows the config value', () => {
    expect(passwordProblem('fourteen chars', { ...context, minLength: 16 })).toBe('too_short');
  });
});

describe('TOTP (rule 12)', () => {
  // RFC 6238 Appendix B, SHA-1, cut to 6 digits.
  const rfcSecret = new TextEncoder().encode('12345678901234567890');

  test.each([
    [59, '287082'],
    [1111111109, '081804'],
    [1234567890, '005924'],
    [2000000000, '279037'],
  ])('RFC 6238 vector at %i s', (seconds, code) => {
    expect(totpCode(rfcSecret, totpStep(new Date(seconds * 1000)))).toBe(code);
  });

  test('one step either side is accepted, two are not', () => {
    const secret = generateTotpSecret();
    const at = new Date('2026-12-07T10:00:15Z');
    const step = totpStep(at);
    expect(matchTotp(secret, totpCode(secret, step), at)).toBe(step);
    expect(matchTotp(secret, totpCode(secret, step - 1), at)).toBe(step - 1);
    expect(matchTotp(secret, totpCode(secret, step + 1), at)).toBe(step + 1);
    expect(matchTotp(secret, totpCode(secret, step - 2), at)).toBeNull();
    expect(matchTotp(secret, totpCode(secret, step + 2), at)).toBeNull();
  });

  test('a code at or before the last used step is refused (single use)', () => {
    const secret = generateTotpSecret();
    const at = new Date('2026-12-07T10:00:15Z');
    const step = totpStep(at);
    expect(matchTotp(secret, totpCode(secret, step), at, step)).toBeNull();
    expect(matchTotp(secret, totpCode(secret, step - 1), at, step - 1)).toBeNull();
    expect(matchTotp(secret, totpCode(secret, step + 1), at, step)).toBe(step + 1);
  });

  test('anything but six digits is refused', () => {
    const secret = generateTotpSecret();
    for (const code of ['', '12345', '1234567', 'abcdef', ' 12345']) {
      expect(matchTotp(secret, code, new Date())).toBeNull();
    }
  });

  test('base32 round trip and the otpauth URI', () => {
    const secret = generateTotpSecret();
    expect(base32Decode(base32Encode(secret))).toEqual(secret);
    expect(base32Encode(new TextEncoder().encode('foobar'))).toBe('MZXW6YTBOI');
    expect(() => base32Decode('not base32!')).toThrow(RangeError);
    const uri = new URL(totpUri(secret, '1minitman', 'ada@staff.example'));
    expect(uri.protocol).toBe('otpauth:');
    expect(uri.host).toBe('totp');
    expect(decodeURIComponent(uri.pathname)).toBe('/1minitman:ada@staff.example');
    expect(uri.searchParams.get('secret')).toBe(base32Encode(secret));
    expect(uri.searchParams.get('issuer')).toBe('1minitman');
    expect(uri.searchParams.get('digits')).toBe('6');
    expect(uri.searchParams.get('period')).toBe('30');
  });
});

describe('recovery codes (rule 15)', () => {
  test('a batch is exactly 10 distinct codes with matching digests', () => {
    const { codes, digests } = newRecoveryCodes();
    expect(codes).toHaveLength(RECOVERY_CODES_PER_BATCH);
    expect(new Set(codes).size).toBe(RECOVERY_CODES_PER_BATCH);
    codes.forEach((code, i) => {
      expect(code).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){3}[0-9A-HJKMNP-TV-Z]{4}$/);
      expect(looksLikeRecoveryCode(code)).toBe(true);
      expect(Buffer.from(recoveryCodeDigest(code)).equals(Buffer.from(digests[i]!))).toBe(true);
      expect(digests[i]!.byteLength).toBe(32);
    });
  });

  test('the digest ignores case, spaces, dashes and look-alike letters', () => {
    const digest = (c: string) => Buffer.from(recoveryCodeDigest(c)).toString('hex');
    expect(normaliseRecoveryCode(' ab1c0-defgh ')).toBe('AB1C0DEFGH');
    expect(digest('ab1c0-defgh')).toBe(digest('ABIC O DEFGH'.replace(' ', '')));
    expect(digest('AB1C0DEFGH')).toBe(digest('abLcO-defgh'));
  });

  test('something that is not a code is told apart before any lookup', () => {
    expect(looksLikeRecoveryCode('123456')).toBe(false);
    expect(looksLikeRecoveryCode('ABCDE-FGHJK')).toBe(false);
    expect(looksLikeRecoveryCode('ABCD-EFGH-JKMN-PQRU')).toBe(false);
    expect(looksLikeRecoveryCode('abcd-efgh-jkmn-pqrs')).toBe(true);
  });
});
