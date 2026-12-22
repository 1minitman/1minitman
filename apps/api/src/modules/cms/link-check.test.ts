import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import {
  checkLink,
  isPublicAddress,
  LinkCheckTimeout,
  type LinkCheckPorts,
  type LinkRequest,
  type LinkResponse,
} from './domain/link-check';
import {
  LINK_CHECK_USER_AGENT,
  linkRequestOptions,
  nodeLinkCheckPorts,
} from './infrastructure/link-checker';

// MOD-15-API-06a (P-0854, TRX-628; coordinator, 22 Dec 2026, Q1): rule 16's link check as an SSRF
// guard. Public addresses only, on every hop; the connection pinned to the address checked (DNS
// rebinding); at most 3 redirects; https only; 5 s in all; HEAD, then GET where HEAD is refused.
// The ports are fakes: no test here reaches the network.

const PUBLIC_A = '93.184.215.14';
const PUBLIC_B = '151.101.1.69';

/** Ports whose lookups answer from a script (one answer per call), and whose requests are logged. */
const fakePorts = (
  answers: Record<string, string[][]>,
  respond: (request: LinkRequest) => LinkResponse | Promise<LinkResponse>,
) => {
  const lookups: string[] = [];
  const requests: LinkRequest[] = [];
  let clock = 0;
  const ports: LinkCheckPorts & { tick(ms: number): void } = {
    resolve: async (host) => {
      lookups.push(host);
      const queue = answers[host] ?? [];
      return queue.length > 1 ? queue.shift()! : (queue[0] ?? []);
    },
    request: async (request) => {
      requests.push(request);
      return respond(request);
    },
    now: () => clock,
    tick: (ms) => {
      clock += ms;
    },
  };
  return { ports, lookups, requests };
};

const ok = (status = 200, location: string | null = null): LinkResponse => ({ status, location });

describe('isPublicAddress', () => {
  test('public IPv4 and IPv6 addresses are public', () => {
    for (const address of [PUBLIC_A, PUBLIC_B, '8.8.8.8', '2606:4700:4700::1111', '2a00:1450::1']) {
      expect({ address, public: isPublicAddress(address) }).toEqual({ address, public: true });
    }
  });

  test('private, loopback, link-local, metadata, reserved and documentation ranges are not', () => {
    for (const address of [
      '0.0.0.0',
      '10.1.2.3',
      '100.64.0.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.0.0.8',
      '192.0.2.10',
      '192.168.1.1',
      '198.18.0.1',
      '198.51.100.7',
      '203.0.113.9',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      'fe80::1',
      'fc00::1',
      'fd12:3456::1',
      'ff02::1',
      '64:ff9b::a00:1',
      '2001::1',
      '2001:db8::1',
      '2002:a00:1::1',
      '3fff::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
      '::ffff:7f00:1',
      'fe80::1%en0',
      'not-an-address',
      '',
    ]) {
      expect({ address, public: isPublicAddress(address) }).toEqual({ address, public: false });
    }
  });

  test('the range edges', () => {
    expect(isPublicAddress('172.15.255.255')).toBe(true);
    expect(isPublicAddress('172.32.0.0')).toBe(true);
    expect(isPublicAddress('100.63.255.255')).toBe(true);
    expect(isPublicAddress('100.128.0.0')).toBe(true);
    expect(isPublicAddress('223.255.255.255')).toBe(true);
    expect(isPublicAddress('1fff:ffff::1')).toBe(false);
    expect(isPublicAddress('2001:200::1')).toBe(true);
    expect(isPublicAddress('::ffff:93.184.215.14')).toBe(true);
  });
});

describe('checkLink', () => {
  test('a working link: one lookup, a HEAD to the address it gave, the status kept', async () => {
    const { ports, lookups, requests } = fakePorts({ 'example.org': [[PUBLIC_A]] }, () => ok(200));
    expect(await checkLink('https://example.org/news?id=1', ports)).toEqual({
      status: 200,
      outcome: 'ok',
    });
    expect(lookups).toEqual(['example.org']);
    expect(requests.map((r) => [r.method, r.address, r.url.toString()])).toEqual([
      ['HEAD', PUBLIC_A, 'https://example.org/news?id=1'],
    ]);
  });

  test('DNS rebinding: the request goes to the address checked, never to a second answer', async () => {
    // The name answers public once, then private: the check must not look it up again.
    const { ports, lookups, requests } = fakePorts(
      { 'rebind.example': [[PUBLIC_A], ['127.0.0.1']] },
      () => ok(405),
    );
    // HEAD refused, so GET: still one lookup, both requests to the first, public address.
    expect(await checkLink('https://rebind.example/', ports)).toEqual({
      status: 405,
      outcome: 'http_error',
    });
    expect(lookups).toEqual(['rebind.example']);
    expect(requests.map((r) => [r.method, r.address])).toEqual([
      ['HEAD', PUBLIC_A],
      ['GET', PUBLIC_A],
    ]);
  });

  test('a name with any address that is not public is refused before any request', async () => {
    const { ports, requests } = fakePorts(
      { 'mixed.example': [[PUBLIC_A, '10.0.0.5']], 'meta.example': [['169.254.169.254']] },
      () => ok(200),
    );
    expect(await checkLink('https://mixed.example/', ports)).toEqual({
      status: 0,
      outcome: 'blocked_address',
    });
    expect(await checkLink('https://meta.example/latest', ports)).toEqual({
      status: 0,
      outcome: 'blocked_address',
    });
    expect(await checkLink('https://127.0.0.1/', ports)).toEqual({
      status: 0,
      outcome: 'blocked_address',
    });
    expect(await checkLink('https://[::1]/', ports)).toEqual({
      status: 0,
      outcome: 'blocked_address',
    });
    expect(requests).toEqual([]);
  });

  test('an IP literal is checked as it is, with no lookup', async () => {
    const { ports, lookups, requests } = fakePorts({}, () => ok(204));
    expect(await checkLink(`https://${PUBLIC_B}/x`, ports)).toEqual({ status: 204, outcome: 'ok' });
    expect(lookups).toEqual([]);
    expect(requests[0]?.address).toBe(PUBLIC_B);
  });

  test('each redirect hop is checked again; one to a private address is refused', async () => {
    // a → b → b/moved: three hops, each looked up and pinned.
    const followed = fakePorts({ 'a.example': [[PUBLIC_A]], 'b.example': [[PUBLIC_B]] }, (r) =>
      r.url.hostname === 'a.example'
        ? ok(301, 'https://b.example/next')
        : r.url.pathname === '/next'
          ? ok(302, '/moved')
          : ok(200),
    );
    expect(await checkLink('https://a.example/', followed.ports)).toEqual({
      status: 200,
      outcome: 'ok',
    });
    expect(followed.requests.map((r) => [r.address, r.url.toString()])).toEqual([
      [PUBLIC_A, 'https://a.example/'],
      [PUBLIC_B, 'https://b.example/next'],
      [PUBLIC_B, 'https://b.example/moved'],
    ]);
    // A redirect into the private network stops there.
    const inside = fakePorts(
      { 'a.example': [[PUBLIC_A]], 'inside.example': [['192.168.0.9']] },
      () => ok(302, 'https://inside.example/admin'),
    );
    expect(await checkLink('https://a.example/', inside.ports)).toEqual({
      status: 0,
      outcome: 'blocked_address',
    });
    expect(inside.requests).toHaveLength(1);
  });

  test('a redirect that leaves https, and the URL as typed, must be https', async () => {
    const { ports } = fakePorts({ 'a.example': [[PUBLIC_A]] }, () =>
      ok(301, 'http://a.example/plain'),
    );
    expect(await checkLink('https://a.example/', ports)).toEqual({
      status: 0,
      outcome: 'not_https',
    });
    expect(await checkLink('http://a.example/', ports)).toEqual({
      status: 0,
      outcome: 'not_https',
    });
  });

  test('more than 3 redirects is refused', async () => {
    const { ports, requests } = fakePorts({ 'loop.example': [[PUBLIC_A]] }, (r) =>
      ok(302, `https://loop.example/${r.url.pathname.length}`),
    );
    expect(await checkLink('https://loop.example/', ports)).toEqual({
      status: 0,
      outcome: 'too_many_redirects',
    });
    // The first request and its 3 redirects; the fourth redirect is not followed.
    expect(requests).toHaveLength(4);
  });

  test('a link that does not answer, or not in time', async () => {
    const nowhere = fakePorts({ 'gone.example': [[]] }, () => ok(200));
    expect(await checkLink('https://gone.example/', nowhere.ports)).toEqual({
      status: 0,
      outcome: 'unreachable',
    });
    const refused = fakePorts({ 'down.example': [[PUBLIC_A]] }, () => {
      throw new Error('ECONNREFUSED');
    });
    expect(await checkLink('https://down.example/', refused.ports)).toEqual({
      status: 0,
      outcome: 'unreachable',
    });
    const slow = fakePorts({ 'slow.example': [[PUBLIC_A]] }, () => {
      throw new LinkCheckTimeout();
    });
    expect(await checkLink('https://slow.example/', slow.ports)).toEqual({
      status: 0,
      outcome: 'timeout',
    });
    // The 5 s are for the whole check: a second hop after the time is spent is not made.
    const spent = fakePorts({ 'a.example': [[PUBLIC_A]] }, () => {
      spent.ports.tick(6000);
      return ok(301, 'https://a.example/next');
    });
    expect(await checkLink('https://a.example/', spent.ports)).toEqual({
      status: 0,
      outcome: 'timeout',
    });
    expect(spent.requests).toHaveLength(1);
  });

  test('a lookup that never answers runs out of time', async () => {
    const ports: LinkCheckPorts = {
      resolve: () => new Promise<string[]>(() => {}),
      request: () => Promise.resolve(ok(200)),
      now: () => Date.now(),
    };
    expect(
      await checkLink('https://hang.example/', ports, { maxRedirects: 3, timeoutMs: 20 }),
    ).toEqual({
      status: 0,
      outcome: 'timeout',
    });
  });

  test('a client or server error is kept as the status it was', async () => {
    const { ports } = fakePorts({ 'a.example': [[PUBLIC_A]] }, () => ok(404));
    expect(await checkLink('https://a.example/', ports)).toEqual({
      status: 404,
      outcome: 'http_error',
    });
  });
});

describe('the real ports (link-checker.ts)', () => {
  test('a request connects to the checked address and names the host only in Host and SNI', () => {
    const options = linkRequestOptions({
      url: new URL('https://news.example:8443/a/b?c=1'),
      address: PUBLIC_A,
      method: 'HEAD',
      timeoutMs: 4000,
    });
    expect(options).toEqual({
      host: PUBLIC_A,
      port: 8443,
      path: '/a/b?c=1',
      method: 'HEAD',
      servername: 'news.example',
      headers: {
        host: 'news.example:8443',
        'user-agent': LINK_CHECK_USER_AGENT,
        accept: '*/*',
      },
      agent: false,
      timeout: 4000,
    });
    // An IP literal sends no server name.
    const literal = linkRequestOptions({
      url: new URL('https://[2606:4700:4700::1111]/'),
      address: '2606:4700:4700::1111',
      method: 'GET',
      timeoutMs: 100,
    });
    expect(literal.servername).toBeUndefined();
    expect(literal.port).toBe(443);
  });

  test('the resolver asks for every address; the response is read for status and Location only', async () => {
    const asked: unknown[] = [];
    let destroyed = false;
    const ports = nodeLinkCheckPorts({
      lookup: async (host, options) => {
        asked.push([host, options]);
        return [
          { address: PUBLIC_A, family: 4 },
          { address: '2606:4700:4700::1111', family: 6 },
        ];
      },
      request: ((options: unknown, callback: (response: unknown) => void) => {
        asked.push(options);
        const outgoing = new EventEmitter() as EventEmitter & { end(): void; destroy(): void };
        outgoing.end = () =>
          callback({
            statusCode: 301,
            headers: { location: 'https://news.example/b' },
            destroy: () => {
              destroyed = true;
            },
          });
        outgoing.destroy = () => {};
        return outgoing;
      }) as never,
    });
    expect(await ports.resolve('news.example')).toEqual([PUBLIC_A, '2606:4700:4700::1111']);
    expect(asked[0]).toEqual(['news.example', { all: true, verbatim: true }]);
    expect(
      await ports.request({
        url: new URL('https://news.example/a'),
        address: PUBLIC_A,
        method: 'HEAD',
        timeoutMs: 1000,
      }),
    ).toEqual({ status: 301, location: 'https://news.example/b' });
    expect((asked[1] as { host: string }).host).toBe(PUBLIC_A);
    expect(destroyed).toBe(true);
  });

  test('a socket timeout becomes LinkCheckTimeout', async () => {
    const ports = nodeLinkCheckPorts({
      lookup: async () => [],
      request: (() => {
        const outgoing = new EventEmitter() as EventEmitter & {
          end(): void;
          destroy(error?: Error): void;
        };
        outgoing.destroy = (error) => {
          if (error) outgoing.emit('error', error);
        };
        outgoing.end = () => outgoing.emit('timeout');
        return outgoing;
      }) as never,
    });
    await expect(
      ports.request({
        url: new URL('https://news.example/'),
        address: PUBLIC_A,
        method: 'HEAD',
        timeoutMs: 10,
      }),
    ).rejects.toBeInstanceOf(LinkCheckTimeout);
  });
});
