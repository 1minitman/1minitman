import { isIP } from 'node:net';

/** Expands an IPv6 address to its eight 16-bit groups, or null when it is not one. */
export const ipv6Groups = (address: string): number[] | null => {
  let text = address.toLowerCase();
  // An embedded IPv4 tail (`::ffff:192.0.2.1`) becomes two groups.
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4?.[1]) {
    const octets = v4[1].split('.').map(Number);
    const [a = 0, b = 0, c = 0, d = 0] = octets;
    text = `${text.slice(0, -v4[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = '', tail, extra] = text.split('::');
  if (extra !== undefined) return null;
  const parse = (part: string) => (part ? part.split(':').map((g) => parseInt(g, 16)) : []);
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  const missing = 8 - left.length - right.length;
  if (tail === undefined ? missing !== 0 : missing < 1) return null;
  const groups = [...left, ...Array<number>(Math.max(0, missing)).fill(0), ...right];
  return groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
};

/**
 * The client address truncated for `api_request_samples.ip_prefix`: /24 for IPv4, /48 for IPv6,
 * as its CHECK requires [SQL], MOD-00 section 4.3 rule 10. Anything that is not an address gives
 * null, so a sample never carries a full IP.
 */
export const ipPrefix = (address: string | undefined): string | null => {
  if (!address) return null;
  const family = isIP(address);
  if (family === 4) {
    const [a, b, c] = address.split('.');
    return `${a}.${b}.${c}.0/24`;
  }
  if (family === 6) {
    const groups = ipv6Groups(address);
    if (!groups) return null;
    // An IPv4-mapped address (`::ffff:192.0.2.1`) is an IPv4 client: its /24, not a /48 that
    // every mapped client would share.
    if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
      const [hi = 0, lo = 0] = groups.slice(6);
      return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.0/24`;
    }
    return `${groups
      .slice(0, 3)
      .map((g) => g.toString(16))
      .join(':')}::/48`;
  }
  return null;
};
