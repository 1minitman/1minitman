import { isIPv4, isIPv6 } from 'node:net';

/**
 * P-1050 (TRX-826): the address an `ip` or `account_ip` limit counts. An IPv4 address counts as
 * itself; an IPv6 address counts as its /64, the block one subscriber is given, so a caller
 * cannot get a fresh allowance by moving to another address inside it. An IPv4-mapped IPv6
 * address (`::ffff:192.0.2.1`) counts as its IPv4 address. Anything else is returned unchanged.
 */
export const ipCounterKey = (ip: string): string => {
  const address = ip.trim().toLowerCase();
  if (isIPv4(address) || !isIPv6(address)) return address;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(address);
  if (mapped && isIPv4(mapped[1]!)) return mapped[1]!;
  return `${expandIPv6(address).slice(0, 4).join(':')}::/64`;
};

/** The eight groups of an IPv6 address, each as lower-case hex without leading zeros. */
const expandIPv6 = (address: string): string[] => {
  const zone = address.indexOf('%');
  let text = zone === -1 ? address : address.slice(0, zone);
  // A trailing dotted IPv4 part is two groups.
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = '', tail] = text.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = tail === undefined || tail === '' ? [] : tail.split(':');
  const fill = tail === undefined ? [] : Array<string>(8 - left.length - right.length).fill('0');
  return [...left, ...fill, ...right].map((group) => parseInt(group, 16).toString(16));
};
