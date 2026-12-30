import { describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { OutboundTimeoutError } from '../../../platform/outbound';
import {
  CLOCK_SKEW_SECONDS,
  createJwksCache,
  createProviderTokenVerifier,
  JWKS_FALLBACK_SECONDS,
  JWKS_REFETCH_MIN_SECONDS,
  PROVIDERS,
  ProviderTokenInvalid,
  ProviderUnavailable,
  timedFetch,
  timedFetchWith,
  unverifiedSubject,
  JWKS_FETCH_TIMEOUT_MS,
  type Fetch,
  type OAuthProvider,
} from './provider-tokens';

// Local keys and a fake fetch: no provider is called. Times are seconds on a fake clock.
const T0 = 1_800_000_000;

const keyPair = (kid: string) => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    kid,
    privateKey,
    jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' },
  };
};
const k1 = keyPair('k1');
const k2 = keyPair('k2');
const stranger = keyPair('k1'); // same kid, other key: a forged signature

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwt = (
  claims: Record<string, unknown>,
  {
    key = k1.privateKey,
    kid = 'k1',
    alg = 'RS256',
  }: { key?: KeyObject; kid?: string; alg?: string } = {},
) => {
  const signing = `${b64({ alg, kid, typ: 'JWT' })}.${b64(claims)}`;
  return `${signing}.${sign('RSA-SHA256', Buffer.from(signing), key).toString('base64url')}`;
};

/** A correctly signed token whose body is not a JSON object. */
const signedRaw = (body: string) => {
  const signing = `${b64({ alg: 'RS256', kid: 'k1' })}.${Buffer.from(body).toString('base64url')}`;
  return `${signing}.${sign('RSA-SHA256', Buffer.from(signing), k1.privateKey).toString('base64url')}`;
};

/** A fetch that serves `keys` and counts calls; `cacheControl` null sends no header. */
const fakeFetch = (keys: unknown[], cacheControl: string | null = 'public, max-age=600') => {
  const calls: string[] = [];
  let served = keys;
  const fetcher: Fetch = (url) => {
    calls.push(url);
    const headers = new Headers(cacheControl ? { 'cache-control': cacheControl } : {});
    return Promise.resolve(new Response(JSON.stringify({ keys: served }), { headers }));
  };
  return { fetcher, calls, serve: (next: unknown[]) => (served = next) };
};

const clock = () => {
  let at = T0;
  return { now: () => at, advance: (seconds: number) => (at += seconds) };
};

const google = (claims: Record<string, unknown> = {}) => ({
  iss: 'https://accounts.google.com',
  aud: 'web-client',
  sub: 'g-123',
  email: ' Person@Example.TEST ',
  email_verified: true,
  given_name: 'Ada',
  family_name: 7,
  nonce: 'raw-nonce',
  iat: T0,
  exp: T0 + 3600,
  ...claims,
});
const apple = (claims: Record<string, unknown> = {}) => ({
  iss: 'https://appleid.apple.com',
  aud: 'app.bundle',
  sub: 'a-456',
  email: 'xyz@privaterelay.appleid.com',
  email_verified: 'true',
  is_private_email: 'true',
  nonce: createHash('sha256').update('raw-nonce').digest('hex'),
  iat: T0,
  exp: T0 + 600,
  ...claims,
});

const setup = (keys: unknown[] = [k1.jwk], cacheControl?: string | null) => {
  const time = clock();
  const fetch = fakeFetch(keys, cacheControl);
  const verifier = createProviderTokenVerifier(createJwksCache(fetch.fetcher, time.now), time.now);
  const check = (
    provider: OAuthProvider,
    idToken: string,
    audiences = ['web-client', 'app.bundle'],
  ) => verifier.verify({ provider, idToken, rawNonce: 'raw-nonce', audiences });
  return { time, fetch, check };
};

const reason = async (promise: Promise<unknown>) => {
  try {
    await promise;
    return 'accepted';
  } catch (error) {
    if (error instanceof ProviderTokenInvalid) return `invalid:${error.reason}`;
    if (error instanceof ProviderUnavailable) return `unavailable:${error.reason}`;
    throw error;
  }
};

describe('provider id tokens (MOD-03-API-06a; GAP-MOD03-27, -28, -33)', () => {
  test('a Google token: the raw nonce, the email trimmed and lower-cased', async () => {
    const { check, fetch } = setup();
    expect(await check('google', jwt(google()))).toEqual({
      provider: 'google',
      sub: 'g-123',
      email: 'person@example.test',
      emailVerified: true,
      isPrivateRelay: false,
      givenName: 'Ada',
      familyName: null,
      expiresAt: T0 + 3600,
    });
    expect(fetch.calls).toEqual([PROVIDERS.google.jwksUrl]);
  });

  test('an Apple token: the nonce hashed, string booleans, a private relay', async () => {
    const { check, fetch } = setup();
    expect(await check('apple', jwt(apple()))).toEqual({
      provider: 'apple',
      sub: 'a-456',
      email: 'xyz@privaterelay.appleid.com',
      emailVerified: true,
      isPrivateRelay: true,
      givenName: null,
      familyName: null,
      expiresAt: T0 + 600,
    });
    expect(fetch.calls).toEqual([PROVIDERS.apple.jwksUrl]);
    // Google's issuer without the scheme is also Google's; no email is null.
    expect(
      await check(
        'google',
        jwt(google({ iss: 'accounts.google.com', email: undefined, aud: ['x', 'web-client'] })),
      ),
    ).toMatchObject({ email: null, emailVerified: true });
  });

  test('every claim that is wrong is refused, each with its reason', async () => {
    const { check } = setup();
    const refusals = await Promise.all([
      reason(check('google', jwt(google({ nonce: 'other' })))),
      reason(check('apple', jwt(apple({ nonce: 'raw-nonce' })))), // Apple's must be hashed
      reason(check('google', jwt(google({ aud: 'someone-else' })))),
      reason(check('google', jwt(google()), [])), // no audience configured accepts nothing
      reason(check('google', jwt(google({ iss: 'https://appleid.apple.com' })))),
      reason(check('apple', jwt(google()))),
      reason(check('google', jwt(google({ exp: T0 - CLOCK_SKEW_SECONDS })))),
      reason(check('google', jwt(google({ exp: '9999999999' })))),
      reason(check('google', jwt(google({ iat: T0 + CLOCK_SKEW_SECONDS + 1 })))),
      reason(check('google', jwt(google({ sub: '' })))),
      reason(check('google', jwt(google(), { key: stranger.privateKey }))),
      reason(check('google', jwt(google(), { alg: 'HS256' }))),
      reason(check('google', 'only.two')),
      reason(check('google', signedRaw('not json'))),
      reason(check('google', `${b64([1])}.${b64({})}.sig`)),
    ]);
    expect(refusals).toEqual([
      'invalid:nonce',
      'invalid:nonce',
      'invalid:audience',
      'invalid:audience',
      'invalid:issuer',
      'invalid:issuer',
      'invalid:expired',
      'invalid:expired',
      'invalid:issued in the future',
      'invalid:subject',
      'invalid:signature',
      'invalid:algorithm',
      'invalid:malformed',
      'invalid:malformed',
      'invalid:malformed',
    ]);
    // Within the skew an expiring token and an early `iat` still pass.
    expect(
      await reason(
        check(
          'google',
          jwt(google({ exp: T0 - CLOCK_SKEW_SECONDS + 1, iat: T0 + CLOCK_SKEW_SECONDS })),
        ),
      ),
    ).toBe('accepted');
  });

  test('an empty raw nonce never matches', async () => {
    const time = clock();
    const fetch = fakeFetch([k1.jwk]);
    const verifier = createProviderTokenVerifier(
      createJwksCache(fetch.fetcher, time.now),
      time.now,
    );
    expect(
      await reason(
        verifier.verify({
          provider: 'google',
          idToken: jwt(google({ nonce: '' })),
          rawNonce: '',
          audiences: ['web-client'],
        }),
      ),
    ).toBe('invalid:nonce');
  });

  test('keys are kept for max-age, then fetched again', async () => {
    const { check, fetch, time } = setup([k1.jwk], 'max-age=600');
    await check('google', jwt(google()));
    time.advance(599);
    await check('google', jwt(google({ exp: T0 + 3600 })));
    expect(fetch.calls).toHaveLength(1);
    time.advance(1);
    await check('google', jwt(google()));
    expect(fetch.calls).toHaveLength(2);
  });

  test('without max-age the keys are kept an hour', async () => {
    const { check, fetch, time } = setup([k1.jwk], null);
    await check('google', jwt(google({ exp: T0 + 7200 })));
    time.advance(JWKS_FALLBACK_SECONDS - 1);
    await check('google', jwt(google({ exp: T0 + 7200 })));
    expect(fetch.calls).toHaveLength(1);
    time.advance(1);
    await check('google', jwt(google({ exp: T0 + 7200 })));
    expect(fetch.calls).toHaveLength(2);
  });

  test('a rotated key: an unseen kid refetches, but not more than once a minute', async () => {
    const { check, fetch, time } = setup([k1.jwk]);
    await check('google', jwt(google()));
    fetch.serve([k1.jwk, k2.jwk]);
    // Too soon after the last fetch: the unseen kid is refused without a call.
    expect(await reason(check('google', jwt(google(), { key: k2.privateKey, kid: 'k2' })))).toBe(
      'invalid:unknown key',
    );
    expect(fetch.calls).toHaveLength(1);
    time.advance(JWKS_REFETCH_MIN_SECONDS);
    expect(await reason(check('google', jwt(google(), { key: k2.privateKey, kid: 'k2' })))).toBe(
      'accepted',
    );
    expect(fetch.calls).toHaveLength(2);
    // A kid the provider does not publish, after a refetch, is still unknown.
    time.advance(JWKS_REFETCH_MIN_SECONDS);
    expect(await reason(check('google', jwt(google(), { kid: 'nope' })))).toBe(
      'invalid:unknown key',
    );
  });

  test('unusable keys are skipped; none usable, or no answer, is provider_error', async () => {
    const odd = [
      { kty: 'EC', kid: 'ec' },
      { ...k1.jwk, kid: undefined },
      { ...k2.jwk, alg: 'RS512' },
      { kty: 'RSA', kid: 'broken' },
    ];
    expect(await reason(setup([...odd, k1.jwk]).check('google', jwt(google())))).toBe('accepted');
    expect(await reason(setup(odd).check('google', jwt(google())))).toBe(
      'unavailable:no usable key',
    );

    const time = clock();
    const answers: [string, Fetch][] = [
      [
        'down',
        () =>
          Promise.reject(
            Object.assign(new Error('read ECONNRESET canary.member@example.com'), {
              code: 'ECONNRESET',
            }),
          ),
      ],
      ['500', () => Promise.resolve(new Response('nope', { status: 500 }))],
      ['not json', () => Promise.resolve(new Response('<html>'))],
      ['no keys', () => Promise.resolve(new Response('{"other":1}'))],
    ];
    const results = [];
    for (const [, fetcher] of answers) {
      const verifier = createProviderTokenVerifier(createJwksCache(fetcher, time.now), time.now);
      results.push(
        await reason(
          verifier.verify({
            provider: 'google',
            idToken: jwt(google()),
            rawNonce: 'raw-nonce',
            audiences: ['web-client'],
          }),
        ),
      );
    }
    expect(results).toEqual([
      'unavailable:keys unreachable (ECONNRESET)',
      'unavailable:keys answered 500',
      'unavailable:keys malformed',
      'unavailable:keys malformed',
    ]);
  });

  test('the unverified subject, for a provider_error row only', () => {
    expect(unverifiedSubject(jwt(google()))).toBe('g-123');
    expect(unverifiedSubject(jwt(google({ sub: 5 })))).toBeNull();
    expect(unverifiedSubject('not-a-token')).toBeNull();
    expect(unverifiedSubject(`a.${b64([1])}.c`)).toBeNull();
  });

  test('timedFetch reads the keys within the timeout, and gives up after it', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: (req) =>
        new URL(req.url).pathname === '/slow/apple'
          ? new Promise<Response>(() => {})
          : new Response('{"keys":[]}', { headers: { 'cache-control': 'max-age=5' } }),
    });
    try {
      const res = await timedFetch(`http://localhost:${server.port}/google`);
      expect([res.status, await res.text(), res.headers.get('cache-control')]).toEqual([
        200,
        '{"keys":[]}',
        'max-age=5',
      ]);
      const started = Date.now();
      const error = await timedFetch(`http://localhost:${server.port}/slow/apple`).catch(
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(OutboundTimeoutError);
      expect((error as OutboundTimeoutError).provider).toBe('apple');
      expect(Date.now() - started).toBeLessThan(JWKS_FETCH_TIMEOUT_MS + 1000);
    } finally {
      await server.stop(true);
    }
  });

  test('timedFetchWith reads vendors.oauth_jwks.timeout_ms on every fetch (P-1005)', async () => {
    // Keys answered after 60 ms: 1000 ms lets them through, 20 ms does not.
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        new Promise<Response>((resolve) => {
          setTimeout(() => resolve(new Response('{"keys":[]}')), 60);
        }),
    });
    try {
      let current = 1000;
      let reads = 0;
      const tuned = timedFetchWith(() => {
        reads += 1;
        return Promise.resolve(current);
      });
      expect((await tuned(`http://localhost:${server.port}/google`)).status).toBe(200);
      current = 20;
      const error = await tuned(`http://localhost:${server.port}/google`).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(OutboundTimeoutError);
      expect(reads).toBe(2);
    } finally {
      await server.stop(true);
    }
  });
});
