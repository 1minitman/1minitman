import { isHttpsUrl, type CMS_LINK_CHECK_OUTCOMES } from '@1minitman/contracts';
import { isIP } from 'node:net';

/*
 * Rule 16's link check (MOD-15-API-06a, P-0854; TRX-628; coordinator, 22 Dec 2026, Q1): the admin
 * API requests a press coverage item's https URL on demand, as a guard against reaching anything
 * but the public internet (SSRF):
 *   * https only, the URL as typed (`isHttpsUrl`), on every hop;
 *   * every address the host resolves to must be public; one that is not refuses the hop;
 *   * the connection goes to the address checked, never to a second lookup of the name, so a name
 *     that answers differently the next time (DNS rebinding) cannot move it;
 *   * at most 3 redirects, each checked again from its own URL;
 *   * 5 s for the whole check; HEAD, then GET only where HEAD is refused, the body never read.
 * Pure but for its ports: the lookup, the request and the clock.
 */

export type LinkCheckOutcome = (typeof CMS_LINK_CHECK_OUTCOMES)[number];

export interface LinkCheckResult {
  /** The last HTTP status for `ok` and `http_error`; 0 when there was no answer to keep. */
  status: number;
  outcome: LinkCheckOutcome;
}

export interface LinkRequest {
  url: URL;
  /** The checked address to connect to; the URL's host goes in `Host` and TLS SNI only. */
  address: string;
  method: 'HEAD' | 'GET';
  timeoutMs: number;
}

export interface LinkResponse {
  status: number;
  location: string | null;
}

export interface LinkCheckPorts {
  /** Every address a name resolves to (IPv4 and IPv6). */
  resolve(hostname: string): Promise<string[]>;
  request(request: LinkRequest): Promise<LinkResponse>;
  /** Milliseconds, for the check's deadline. */
  now(): number;
}

/** A request or lookup that ran out of the check's time. */
export class LinkCheckTimeout extends Error {
  constructor() {
    super('link check timed out');
  }
}

export const LINK_CHECK_LIMITS = { maxRedirects: 3, timeoutMs: 5000 } as const;

// Addresses -------------------------------------------------------------------------------------

/** An IPv4 address as its four octets, or null. */
const ipv4Octets = (text: string): number[] | null => {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (part.length === 0 || part.length > 3) return null;
    for (const character of part) if (character < '0' || character > '9') return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
};

/** An IPv6 address as its eight 16-bit groups (an IPv4 tail read as two), or null. */
const ipv6Groups = (text: string): number[] | null => {
  if (text.includes('%')) return null; // A zone id names a local interface.
  let body = text;
  if (body.includes('.')) {
    // `::ffff:1.2.3.4` is written again as `::ffff:102:304`.
    const lastColon = body.lastIndexOf(':');
    const octets = lastColon < 0 ? null : ipv4Octets(body.slice(lastColon + 1));
    if (!octets) return null;
    const high = ((octets[0]! << 8) | octets[1]!).toString(16);
    const low = ((octets[2]! << 8) | octets[3]!).toString(16);
    body = `${body.slice(0, lastColon + 1)}${high}:${low}`;
  }
  const halves = body.split('::');
  if (halves.length > 2) return null;
  const parse = (half: string): number[] | null => {
    if (half === '') return [];
    const groups: number[] = [];
    for (const group of half.split(':')) {
      if (group.length === 0 || group.length > 4) return null;
      for (const character of group.toLowerCase()) {
        if (!((character >= '0' && character <= '9') || (character >= 'a' && character <= 'f'))) {
          return null;
        }
      }
      groups.push(parseInt(group, 16));
    }
    return groups;
  };
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  if (!head || !rest) return null;
  const known = head.length + rest.length;
  if (halves.length === 1 ? known !== 8 : known > 7) return null;
  return [...head, ...new Array<number>(8 - known).fill(0), ...rest];
};

/** IPv4 ranges that are not the public internet (RFC 6890 and its updates). */
const IPV4_NOT_PUBLIC: readonly [number, number, number, number, number][] = [
  [0, 0, 0, 0, 8], // "this network"
  [10, 0, 0, 0, 8], // private
  [100, 64, 0, 0, 10], // shared address space (carrier NAT)
  [127, 0, 0, 0, 8], // loopback
  [169, 254, 0, 0, 16], // link-local, cloud metadata
  [172, 16, 0, 0, 12], // private
  [192, 0, 0, 0, 24], // IETF protocol assignments
  [192, 0, 2, 0, 24], // documentation
  [192, 88, 99, 0, 24], // 6to4 relay anycast
  [192, 168, 0, 0, 16], // private
  [198, 18, 0, 0, 15], // benchmarking
  [198, 51, 100, 0, 24], // documentation
  [203, 0, 113, 0, 24], // documentation
  [224, 0, 0, 0, 4], // multicast
  [240, 0, 0, 0, 4], // reserved, and the broadcast address
];

const inIpv4Range = (octets: readonly number[], range: readonly number[]): boolean => {
  const value = ((octets[0]! << 24) | (octets[1]! << 16) | (octets[2]! << 8) | octets[3]!) >>> 0;
  const base = ((range[0]! << 24) | (range[1]! << 16) | (range[2]! << 8) | range[3]!) >>> 0;
  const bits = range[4]!;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (value & mask) >>> 0 === (base & mask) >>> 0;
};

const ipv4IsPublic = (octets: readonly number[]): boolean =>
  !IPV4_NOT_PUBLIC.some((range) => inIpv4Range(octets, range));

/** The first `bits` bits of an IPv6 address match `prefix` (given as groups). */
const ipv6Starts = (
  groups: readonly number[],
  prefix: readonly number[],
  bits: number,
): boolean => {
  for (let i = 0; i < prefix.length; i += 1) {
    const take = Math.min(16, bits - i * 16);
    if (take <= 0) return true;
    const mask = (0xffff << (16 - take)) & 0xffff;
    if ((groups[i]! & mask) !== (prefix[i]! & mask)) return false;
  }
  return true;
};

const ipv6IsPublic = (groups: readonly number[]): boolean => {
  // An IPv4-mapped address (::ffff:a.b.c.d) is the IPv4 address it carries.
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return ipv4IsPublic([groups[6]! >> 8, groups[6]! & 0xff, groups[7]! >> 8, groups[7]! & 0xff]);
  }
  // Only global unicast (2000::/3) is public, less its special-purpose and documentation blocks.
  if (!ipv6Starts(groups, [0x2000], 3)) return false;
  if (ipv6Starts(groups, [0x2001, 0x0000], 23)) return false; // IETF protocol assignments, Teredo
  if (ipv6Starts(groups, [0x2001, 0x0db8], 32)) return false; // documentation
  if (ipv6Starts(groups, [0x2002], 16)) return false; // 6to4
  if (ipv6Starts(groups, [0x3fff, 0x0000], 20)) return false; // documentation (RFC 9637)
  return true;
};

/** True only for an address on the public internet; anything unparsable is not. */
export const isPublicAddress = (address: string): boolean => {
  const family = isIP(address);
  if (family === 4) {
    const octets = ipv4Octets(address);
    return octets !== null && ipv4IsPublic(octets);
  }
  if (family === 6) {
    const groups = ipv6Groups(address);
    return groups !== null && ipv6IsPublic(groups);
  }
  return false;
};

// The check -------------------------------------------------------------------------------------

/** `URL.hostname` without the brackets of an IPv6 literal. */
const bareHost = (url: URL): string =>
  url.hostname.startsWith('[') && url.hostname.endsWith(']')
    ? url.hostname.slice(1, -1)
    : url.hostname;

/** Runs `work` within the time left, else rejects with `LinkCheckTimeout`. */
const withinTime = <T>(work: Promise<T>, leftMs: number): Promise<T> => {
  if (leftMs <= 0) return Promise.reject(new LinkCheckTimeout());
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new LinkCheckTimeout()), leftMs);
    }),
  ]).finally(() => clearTimeout(timer));
};

/** HEAD refused as a method: ask again with GET. */
const HEAD_REFUSED = new Set([405, 501]);

/** Checks one https link under the guard; never throws. */
export const checkLink = async (
  link: string,
  ports: LinkCheckPorts,
  limits: { maxRedirects: number; timeoutMs: number } = LINK_CHECK_LIMITS,
): Promise<LinkCheckResult> => {
  const deadline = ports.now() + limits.timeoutMs;
  const left = () => deadline - ports.now();
  let current = link;
  for (let hop = 0; ; hop += 1) {
    if (!isHttpsUrl(current)) return { status: 0, outcome: 'not_https' };
    const url = new URL(current);
    const host = bareHost(url);
    let addresses: string[];
    try {
      addresses = isIP(host) ? [host] : await withinTime(ports.resolve(host), left());
    } catch (error) {
      return { status: 0, outcome: error instanceof LinkCheckTimeout ? 'timeout' : 'unreachable' };
    }
    if (addresses.length === 0) return { status: 0, outcome: 'unreachable' };
    if (!addresses.every(isPublicAddress)) return { status: 0, outcome: 'blocked_address' };
    // Pinned: the request connects to this address, not to the name looked up again.
    const address = addresses[0]!;
    let response: LinkResponse;
    try {
      response = await withinTime(
        ports.request({ url, address, method: 'HEAD', timeoutMs: left() }),
        left(),
      );
      if (HEAD_REFUSED.has(response.status)) {
        response = await withinTime(
          ports.request({ url, address, method: 'GET', timeoutMs: left() }),
          left(),
        );
      }
    } catch (error) {
      return { status: 0, outcome: error instanceof LinkCheckTimeout ? 'timeout' : 'unreachable' };
    }
    const { status, location } = response;
    if (status >= 300 && status < 400 && location !== null) {
      if (hop >= limits.maxRedirects) return { status: 0, outcome: 'too_many_redirects' };
      try {
        current = new URL(location, url).toString();
      } catch {
        return { status: 0, outcome: 'unreachable' };
      }
      continue;
    }
    return status >= 200 && status < 400
      ? { status, outcome: 'ok' }
      : { status, outcome: 'http_error' };
  }
};
