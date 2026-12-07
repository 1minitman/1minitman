import { describe, expect, test } from 'bun:test';
import {
  clientIdentityHeaders,
  createAdminClient,
  createMemberClient,
  createPublicClient,
} from './client';

describe('client identity headers (GAP-MOD00-39 (b))', () => {
  test('the platform is always sent; the version only when it is a semantic version', () => {
    expect(clientIdentityHeaders({ platform: 'web', version: '0.1.0' })).toEqual({
      'X-Client-Platform': 'web',
      'X-Client-Version': '0.1.0',
    });
    expect(clientIdentityHeaders({ platform: 'ios', version: '2.4.1-beta.2+build.7' })).toEqual({
      'X-Client-Platform': 'ios',
      'X-Client-Version': '2.4.1-beta.2+build.7',
    });
    for (const version of [undefined, '', '1.2', 'v1.2.3', '1.2.3 ', 'abc1234']) {
      expect(clientIdentityHeaders({ platform: 'unknown', version })).toEqual({
        'X-Client-Platform': 'unknown',
      });
    }
  });

  const capture = () => {
    const requests: Request[] = [];
    const fetch = (request: Request) => {
      requests.push(request);
      return Promise.resolve(Response.json({ status: 'ok' }));
    };
    return { requests, fetch };
  };

  test('a client created with an identity sends both headers on every request', async () => {
    const { requests, fetch } = capture();
    const api = createAdminClient({
      baseUrl: 'http://api.invalid',
      fetch,
      client: { platform: 'web', version: '0.1.0' },
    });
    await api.GET('/health');
    await api.GET('/ready');
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.headers.get('X-Client-Platform')).toBe('web');
      expect(request.headers.get('X-Client-Version')).toBe('0.1.0');
    }
  });

  test('a client created without an identity sends neither header', async () => {
    const { requests, fetch } = capture();
    await createPublicClient({ baseUrl: 'http://api.invalid', fetch }).GET('/health');
    expect(requests[0]?.headers.has('X-Client-Platform')).toBe(false);
    expect(requests[0]?.headers.has('X-Client-Version')).toBe(false);
  });

  test('an unusable version is left out, and the platform still goes', async () => {
    const { requests, fetch } = capture();
    await createMemberClient({
      baseUrl: 'http://api.invalid',
      fetch,
      client: { platform: 'android', version: 'dev' },
    }).GET('/health');
    expect(requests[0]?.headers.get('X-Client-Platform')).toBe('android');
    expect(requests[0]?.headers.has('X-Client-Version')).toBe(false);
  });
});
