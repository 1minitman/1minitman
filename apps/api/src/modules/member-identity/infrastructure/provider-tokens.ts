import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { errorLabel } from '../../../platform/logger';
import { withOutboundTimeout } from '../../../platform/outbound';
import type { VerifyInput } from '../application/oauth-ports';
import {
  ProviderTokenInvalid,
  ProviderUnavailable,
  type OAuthProvider,
  type ProviderIdentity,
} from '../domain/provider-token';

// Google and Apple id tokens (MOD-03-API-06a, rule 16). Both are RS256 JWTs signed with keys the
// provider publishes as a JWKS. GAP-MOD03-27: the app sends the raw nonce it gave the provider;
// Google's `nonce` claim is that value, Apple's is its SHA-256 in hex. GAP-MOD03-28: the accepted
// audiences are server-side settings (Google's web, iOS and Android client ids; Apple's Services
// ID and the app's bundle id). GAP-MOD03-33: the keys are cached for the response's
// `Cache-Control: max-age`, else an hour; with no valid key the answer is `provider_error`.

export {
  ProviderTokenInvalid,
  ProviderUnavailable,
  unverifiedSubject,
  type OAuthProvider,
  type ProviderIdentity,
} from '../domain/provider-token';

interface ProviderSpec {
  issuers: readonly string[];
  jwksUrl: string;
  /** The `nonce` claim the provider writes for the raw nonce the app sent. */
  expectedNonce: (raw: string) => string;
}

export const PROVIDERS: Record<OAuthProvider, ProviderSpec> = {
  google: {
    issuers: ['https://accounts.google.com', 'accounts.google.com'],
    jwksUrl: 'https://www.googleapis.com/oauth2/v3/certs',
    expectedNonce: (raw) => raw,
  },
  apple: {
    issuers: ['https://appleid.apple.com'],
    jwksUrl: 'https://appleid.apple.com/auth/keys',
    expectedNonce: (raw) => createHash('sha256').update(raw).digest('hex'),
  },
};

/** Without a usable `max-age`, keys are kept this long (GAP-MOD03-33). */
export const JWKS_FALLBACK_SECONDS = 3600;
/** Clock skew allowed on `exp` and `iat`. */
export const CLOCK_SKEW_SECONDS = 60;
/** An unknown `kid` refetches the keys at most this often, so junk tokens cannot hammer them. */
export const JWKS_REFETCH_MIN_SECONDS = 60;

export type Fetch = (url: string) => Promise<Response>;

/**
 * Every outbound call has a timeout (1MM-STD-16 §6). No source gives the number: a coded default
 * under GAP-STD16-02, the readiness probes' 2 seconds. The keys are fetched about once an hour, so
 * this is not on a request's normal path.
 */
export const JWKS_FETCH_TIMEOUT_MS = 2000;

/**
 * The providers' key endpoints through the outbound timeout helper; the body is read inside it,
 * so reading is bounded too. A timeout is a `ProviderUnavailable` like any other failure.
 * `timeoutMs` is a number or a reader of `vendors.oauth_jwks.timeout_ms` asked on every fetch
 * (P-1005, TRX-781).
 */
export const timedFetchWith =
  (timeoutMs: number | (() => Promise<number>)): Fetch =>
  async (url) =>
    withOutboundTimeout(
      {
        provider: url.includes('apple') ? 'apple' : 'google',
        timeoutMs: typeof timeoutMs === 'function' ? await timeoutMs() : timeoutMs,
      },
      async (signal) => {
        const res = await fetch(url, { signal });
        return new Response(await res.text(), { status: res.status, headers: res.headers });
      },
    );

/** `timedFetchWith` at the coded timeout, for callers that read no key. */
export const timedFetch: Fetch = timedFetchWith(JWKS_FETCH_TIMEOUT_MS);

/** The JWK fields read here; the rest go to `createPublicKey` as they came. */
interface PublishedKey {
  kty?: unknown;
  kid?: unknown;
  alg?: unknown;
}

interface CachedKeys {
  keys: Map<string, KeyObject>;
  fetchedAt: number;
  expiresAt: number;
}

const maxAge = (header: string | null): number | null => {
  const match = /(?:^|,)\s*max-age=(\d+)/i.exec(header ?? '');
  return match ? Number(match[1]) : null;
};

/** The providers' signing keys, cached per provider. `now` is in seconds. */
export const createJwksCache = (fetcher: Fetch, now: () => number = () => Date.now() / 1000) => {
  const cache = new Map<OAuthProvider, CachedKeys>();

  const load = async (provider: OAuthProvider): Promise<CachedKeys> => {
    let res: Response;
    try {
      res = await fetcher(PROVIDERS[provider].jwksUrl);
    } catch (error) {
      // P-1328: the label, not the message: `reason` is logged (1MM-STD-14 section 16 rule 10).
      throw new ProviderUnavailable(`keys unreachable (${errorLabel(error)})`);
    }
    if (!res.ok) throw new ProviderUnavailable(`keys answered ${res.status}`);
    const body = (await res.json().catch(() => null)) as { keys?: unknown } | null;
    if (!body || !Array.isArray(body.keys)) throw new ProviderUnavailable('keys malformed');
    const keys = new Map<string, KeyObject>();
    for (const jwk of body.keys as PublishedKey[]) {
      if (jwk.kty !== 'RSA' || typeof jwk.kid !== 'string' || (jwk.alg && jwk.alg !== 'RS256')) {
        continue;
      }
      try {
        const input = { key: jwk, format: 'jwk' } as unknown as Parameters<
          typeof createPublicKey
        >[0];
        keys.set(jwk.kid, createPublicKey(input));
      } catch {
        // A key that does not import is skipped; the others still serve.
      }
    }
    if (keys.size === 0) throw new ProviderUnavailable('no usable key');
    const at = now();
    const entry = {
      keys,
      fetchedAt: at,
      expiresAt: at + (maxAge(res.headers.get('cache-control')) ?? JWKS_FALLBACK_SECONDS),
    };
    cache.set(provider, entry);
    return entry;
  };

  return {
    /** The key for `kid`: from the cache while fresh, else (or for an unseen kid) refetched. */
    async key(provider: OAuthProvider, kid: string): Promise<KeyObject | null> {
      const entry = cache.get(provider);
      const at = now();
      if (entry && at < entry.expiresAt) {
        const hit = entry.keys.get(kid);
        if (hit) return hit;
        // A rotated key: refetch, but not more often than JWKS_REFETCH_MIN_SECONDS.
        if (at - entry.fetchedAt < JWKS_REFETCH_MIN_SECONDS) return null;
      }
      return (await load(provider)).keys.get(kid) ?? null;
    },
  };
};

export type JwksCache = ReturnType<typeof createJwksCache>;

const fromB64url = (part: string) => Buffer.from(part, 'base64url');

const json = (part: string): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(fromB64url(part).toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // falls through
  }
  throw new ProviderTokenInvalid('malformed');
};

/** Apple writes some booleans as the strings "true" and "false". */
const flag = (value: unknown) => value === true || value === 'true';

const text = (value: unknown) => (typeof value === 'string' ? value : null);

export type { VerifyInput } from '../application/oauth-ports';

/** Checks signature, issuer, audience, time and nonce; returns who the token names. */
export const createProviderTokenVerifier = (
  jwks: JwksCache,
  now: () => number = () => Date.now() / 1000,
) => ({
  async verify(input: VerifyInput): Promise<ProviderIdentity> {
    const spec = PROVIDERS[input.provider];
    const parts = input.idToken.split('.');
    if (parts.length !== 3) throw new ProviderTokenInvalid('malformed');
    const [head, body, signature] = parts as [string, string, string];
    const header = json(head);
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') {
      throw new ProviderTokenInvalid('algorithm');
    }
    const key = await jwks.key(input.provider, header.kid);
    if (!key) throw new ProviderTokenInvalid('unknown key');
    if (!verify('RSA-SHA256', Buffer.from(`${head}.${body}`), key, fromB64url(signature))) {
      throw new ProviderTokenInvalid('signature');
    }
    const claims = json(body);
    if (typeof claims.iss !== 'string' || !spec.issuers.includes(claims.iss)) {
      throw new ProviderTokenInvalid('issuer');
    }
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (
      input.audiences.length === 0 ||
      !audiences.some((aud) => input.audiences.includes(aud as string))
    ) {
      throw new ProviderTokenInvalid('audience');
    }
    const at = now();
    if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_SECONDS <= at) {
      throw new ProviderTokenInvalid('expired');
    }
    if (typeof claims.iat === 'number' && claims.iat - CLOCK_SKEW_SECONDS > at) {
      throw new ProviderTokenInvalid('issued in the future');
    }
    if (typeof claims.sub !== 'string' || claims.sub === '')
      throw new ProviderTokenInvalid('subject');
    if (input.rawNonce === '' || claims.nonce !== spec.expectedNonce(input.rawNonce)) {
      throw new ProviderTokenInvalid('nonce');
    }
    return {
      provider: input.provider,
      sub: claims.sub,
      email: typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : null,
      emailVerified: flag(claims.email_verified),
      isPrivateRelay: input.provider === 'apple' && flag(claims.is_private_email),
      givenName: text(claims.given_name),
      familyName: text(claims.family_name),
      expiresAt: claims.exp,
    };
  },
});

export type ProviderTokenVerifier = ReturnType<typeof createProviderTokenVerifier>;
