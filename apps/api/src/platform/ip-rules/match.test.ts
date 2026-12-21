import { describe, expect, test } from 'bun:test';
import { contains, parseAddress, parseCidr } from './match';

// CIDR containment for the IP rule check (MOD-17-API-02, P-0771; MOD-17 plan §9: IPv6 rule, /0).

const inside = (cidr: string, ip: string) => contains(parseCidr(cidr)!, parseAddress(ip)!);

describe('the IP rule matcher', () => {
  test('IPv4: a /24, a /32 exactly, a /0 covers every IPv4 address', () => {
    expect(inside('198.51.100.0/24', '198.51.100.7')).toBe(true);
    expect(inside('198.51.100.0/24', '198.51.101.7')).toBe(false);
    expect(inside('203.0.113.9/32', '203.0.113.9')).toBe(true);
    expect(inside('203.0.113.9/32', '203.0.113.10')).toBe(false);
    expect(inside('0.0.0.0/0', '192.0.2.1')).toBe(true);
    expect(inside('0.0.0.0/0', '2001:db8::1')).toBe(false);
  });

  test('IPv6: a /48, a /128 exactly, a ::/0; families never cross', () => {
    expect(inside('2001:db8:abcd::/48', '2001:db8:abcd:12::5')).toBe(true);
    expect(inside('2001:db8:abcd::/48', '2001:db8:abce::5')).toBe(false);
    expect(inside('2001:db8::1/128', '2001:db8::1')).toBe(true);
    expect(inside('2001:db8::1/128', '2001:db8::2')).toBe(false);
    expect(inside('::/0', '2001:db8::1')).toBe(true);
    expect(inside('::/0', '192.0.2.1')).toBe(false);
  });

  test('an IPv4-mapped IPv6 address is its IPv4 address, in either direction', () => {
    expect(inside('198.51.100.0/24', '::ffff:198.51.100.7')).toBe(true);
    expect(inside('::ffff:198.51.100.0/120', '198.51.100.7')).toBe(true);
    expect(inside('::ffff:198.51.100.0/120', '198.51.101.7')).toBe(false);
  });

  test('a host CIDR without a length is the single address; nonsense parses to null', () => {
    expect(inside('203.0.113.9', '203.0.113.9')).toBe(true);
    expect(parseCidr('203.0.113.0/33')).toBeNull();
    expect(parseCidr('not-an-ip/8')).toBeNull();
    expect(parseCidr('203.0.113.0/x')).toBeNull();
    expect(parseAddress('unknown')).toBeNull();
    expect(parseAddress('1:2:3::4::5')).toBeNull();
  });
});
