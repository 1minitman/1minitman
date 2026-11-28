import { expect, test } from 'bun:test';
import { ipPrefix } from './ip-prefix';

test('IPv4 is truncated to /24 and IPv6 to /48 (MOD-00 rule 10)', () => {
  expect(ipPrefix('192.0.2.77')).toBe('192.0.2.0/24');
  expect(ipPrefix('2001:db8:abcd:12::1')).toBe('2001:db8:abcd::/48');
  expect(ipPrefix('2001:db8::1')).toBe('2001:db8:0::/48');
  expect(ipPrefix('::1')).toBe('0:0:0::/48');
  expect(ipPrefix('fe80::1%en0')).toBe('fe80:0:0::/48');
  expect(ipPrefix('::ffff:192.0.2.1')).toBe('192.0.2.0/24');
  expect(ipPrefix('::FFFF:c000:0201')).toBe('192.0.2.0/24');
  expect(ipPrefix('64:ff9b::192.0.2.1')).toBe('64:ff9b:0::/48');
  expect(ipPrefix('2001:0db8:0001:0002:0003:0004:0005:0006')).toBe('2001:db8:1::/48');
});

test('anything that is not an address gives null', () => {
  for (const value of [undefined, '', 'unknown', '999.1.1.1', '1::2::3']) {
    expect(ipPrefix(value)).toBeNull();
  }
});
