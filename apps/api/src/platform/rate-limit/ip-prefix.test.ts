import { describe, expect, test } from 'bun:test';
import { ipCounterKey } from './ip-prefix';
import { failsClosed, type RateLimitPolicy } from './policies';

describe('the address a limit counts (P-1050, TRX-826)', () => {
  test('IPv4 counts as itself', () => {
    expect(ipCounterKey('198.51.100.7')).toBe('198.51.100.7');
    expect(ipCounterKey(' 198.51.100.7 ')).toBe('198.51.100.7');
  });

  test('every address in one IPv6 /64 counts as the same subject', () => {
    const one = ipCounterKey('2001:db8:aa:bb:1:2:3:4');
    expect(one).toBe('2001:db8:aa:bb::/64');
    expect(ipCounterKey('2001:DB8:AA:BB:ffff:ffff:ffff:ffff')).toBe(one);
    expect(ipCounterKey('2001:0db8:00aa:00bb::1')).toBe(one);
    expect(ipCounterKey('2001:db8:aa:bb::')).toBe(one);
    expect(ipCounterKey('2001:db8:aa:bb::5%en0')).toBe(one);
  });

  test('another /64 is another subject', () => {
    expect(ipCounterKey('2001:db8:aa:bc::1')).not.toBe(ipCounterKey('2001:db8:aa:bb::1'));
    expect(ipCounterKey('::1')).toBe('0:0:0:0::/64');
    expect(ipCounterKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
  });

  test('an IPv4-mapped address counts as its IPv4 address; other text is kept', () => {
    expect(ipCounterKey('::ffff:198.51.100.7')).toBe('198.51.100.7');
    expect(ipCounterKey('unknown')).toBe('unknown');
  });
});

describe('failing closed (DEC-002; P-1050)', () => {
  const policy: RateLimitPolicy = {
    key: 'k',
    scope: 'ip',
    maxRequests: 1,
    windowSeconds: 1,
    lockoutSeconds: null,
    algorithm: 'sliding_window',
    isActive: true,
  };
  test('a lockout policy, or one marked fail_closed, refuses; any other lets the request by', () => {
    expect(failsClosed(policy)).toBe(false);
    expect(failsClosed({ ...policy, failClosed: false })).toBe(false);
    expect(failsClosed({ ...policy, failClosed: true })).toBe(true);
    expect(failsClosed({ ...policy, lockoutSeconds: 60 })).toBe(true);
  });
});
