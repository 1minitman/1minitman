import { describe, expect, test } from 'bun:test';
import { inetOrNull } from './inet';

// P-1332 (TRX-1106): request-derived addresses are validated before storage.

describe('inetOrNull', () => {
  test('a malformed value gives null', () => {
    for (const value of [
      '1.2.3',
      '999.1.1.1',
      '1.2.3.4.5',
      '::g',
      '1.2.3.4, 5.6.7.8',
      'abc',
      '',
      'unknown',
      ' 1.2.3.4',
      '1.2.3.4/24',
      '[2001:db8::1]',
      // A zone id: `isIP` takes it, PostgreSQL's `inet` does not.
      'fe80::1%eth0',
      '1'.repeat(10_000),
      `${'1:'.repeat(5_000)}1`,
    ]) {
      expect(inetOrNull(value)).toBeNull();
    }
  });

  test('null and undefined give null', () => {
    expect(inetOrNull(null)).toBeNull();
    expect(inetOrNull(undefined)).toBeNull();
  });

  test('a valid IPv4 or IPv6 address is kept as it is', () => {
    for (const value of [
      '192.0.2.1',
      '0.0.0.0',
      '255.255.255.255',
      '2001:db8::7',
      '::1',
      '::',
      '::ffff:192.0.2.1',
      '2001:0db8:0000:0000:0000:0000:0000:0001',
      'FE80::1',
    ]) {
      expect(inetOrNull(value)).toBe(value);
    }
  });
});
