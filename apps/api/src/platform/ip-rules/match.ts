import { isIP } from 'node:net';
import { ipv6Groups } from '../observability/ip-prefix';

// CIDR containment for the IP rule check (MOD-17-API-02, P-0771): IPv4 and IPv6, any prefix
// length from /0. An IPv4-mapped IPv6 address (`::ffff:192.0.2.1`) is its IPv4 address, so a
// v4 rule covers it.

/** An address as its family and value; null when it is not an address. */
export interface ParsedAddress {
  family: 4 | 6;
  value: bigint;
}

const v4Value = (address: string): bigint =>
  address.split('.').reduce((acc, octet) => (acc << 8n) | BigInt(Number(octet)), 0n);

export const parseAddress = (address: string): ParsedAddress | null => {
  const family = isIP(address);
  if (family === 4) return { family: 4, value: v4Value(address) };
  if (family !== 6) return null;
  const groups = ipv6Groups(address);
  if (!groups) return null;
  // ::ffff:a.b.c.d (the first 80 bits zero, then 0xffff) is an IPv4 client.
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return { family: 4, value: (BigInt(groups[6]!) << 16n) | BigInt(groups[7]!) };
  }
  return { family: 6, value: groups.reduce((acc, g) => (acc << 16n) | BigInt(g), 0n) };
};

/** A CIDR as its network: family, the masked value and the prefix length. */
export interface ParsedCidr {
  family: 4 | 6;
  network: bigint;
  bits: number;
}

export const parseCidr = (cidr: string): ParsedCidr | null => {
  const [address, length] = cidr.split('/');
  const parsed = parseAddress(address ?? '');
  if (!parsed) return null;
  const width = parsed.family === 4 ? 32 : 128;
  // An IPv4-mapped network written in IPv6 form keeps its length relative to 128 bits.
  const mappedShift = isIP(address ?? '') === 6 && parsed.family === 4 ? 96 : 0;
  const bits = length === undefined ? width : Number(length) - mappedShift;
  if (!Number.isInteger(bits) || bits < 0 || bits > width) return null;
  const host = width - bits;
  return { family: parsed.family, network: (parsed.value >> BigInt(host)) << BigInt(host), bits };
};

/** Whether `address` lies inside `cidr` (both already parsed). */
export const contains = (cidr: ParsedCidr, address: ParsedAddress): boolean => {
  if (cidr.family !== address.family) return false;
  const host = BigInt((cidr.family === 4 ? 32 : 128) - cidr.bits);
  return (address.value >> host) << host === cidr.network;
};
