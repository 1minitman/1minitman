import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';
import type { AccessTokenVerifier, ClientKind, MemberPrincipal } from '../../../platform/auth';

// Member access tokens (MOD-03-API-02, rule 14, [TR §8.1], 1MM-ADR-0007): a compact JWS signed
// with Ed25519 (`alg: EdDSA`), valid for 15 minutes. Built on node:crypto, no JWT library.
// Header `{alg, typ, kid}`, where `kid` is the RFC 7638 thumbprint of the public key; claims
// `iss`, `sub` (the member), `sid` (the session), `iat`, `exp`.

/**
 * The `iss` of this environment's tokens. Per environment, so a token from one environment never
 * verifies in another even if a key pair were reused (TRX-139).
 */
export const accessTokenIssuer = (appEnv: string) => `1minitman-api:${appEnv}`;

/** [TR §8.1]: an access token lives 15 minutes. */
export const ACCESS_TOKEN_SECONDS = 15 * 60;

/** Leeway for clocks between replicas, on `iat` only; `exp` is never extended. */
const IAT_LEEWAY_SECONDS = 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const b64url = (bytes: Uint8Array | string) => Buffer.from(bytes).toString('base64url');
const fromB64url = (text: string) => Buffer.from(text, 'base64url');
const isB64url = (text: string) => /^[A-Za-z0-9_-]+$/.test(text);

export class AccessTokenKeyError extends Error {
  override readonly name = 'AccessTokenKeyError';
}

/** A PEM from the environment, where line breaks may be written as `\n`. */
const pem = (value: string) => value.trim().replace(/\\n/g, '\n');

/** The RFC 7638 thumbprint of an Ed25519 public key. */
export const keyThumbprint = (key: KeyObject): string => {
  const jwk = key.export({ format: 'jwk' });
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x });
  return createHash('sha256').update(canonical).digest('base64url');
};

export interface AccessTokenKeys {
  privateKey: KeyObject;
  publicKey: KeyObject;
  kid: string;
}

/**
 * The key pair from `JWT_PRIVATE_KEY` and `JWT_PUBLIC_KEY` (Ed25519 PEM), or null when both are
 * empty. Throws when only one is set, when either is not Ed25519, or when they are not a pair.
 */
export const accessTokenKeysFromEnv = (env: {
  JWT_PRIVATE_KEY: string;
  JWT_PUBLIC_KEY: string;
}): AccessTokenKeys | null => {
  const privatePem = pem(env.JWT_PRIVATE_KEY);
  const publicPem = pem(env.JWT_PUBLIC_KEY);
  if (!privatePem && !publicPem) return null;
  if (!privatePem || !publicPem) {
    throw new AccessTokenKeyError('set both JWT_PRIVATE_KEY and JWT_PUBLIC_KEY, or neither');
  }
  let privateKey: KeyObject;
  let publicKey: KeyObject;
  try {
    privateKey = createPrivateKey(privatePem);
    publicKey = createPublicKey(publicPem);
  } catch {
    throw new AccessTokenKeyError('JWT_PRIVATE_KEY or JWT_PUBLIC_KEY is not a PEM key');
  }
  if (privateKey.asymmetricKeyType !== 'ed25519' || publicKey.asymmetricKeyType !== 'ed25519') {
    throw new AccessTokenKeyError('the JWT keys must be Ed25519');
  }
  const kid = keyThumbprint(publicKey);
  if (keyThumbprint(createPublicKey(privateKey)) !== kid) {
    throw new AccessTokenKeyError('JWT_PUBLIC_KEY is not the public half of JWT_PRIVATE_KEY');
  }
  return { privateKey, publicKey, kid };
};

export interface IssuedAccessToken {
  token: string;
  expiresAt: Date;
}

export interface AccessTokens extends AccessTokenVerifier {
  issue(input: { memberId: string; sessionId: string; clientKind: ClientKind }): IssuedAccessToken;
}

/** Signs and verifies member access tokens with one key pair; `issuer` is the API origin. */
export const createAccessTokens = (
  keys: AccessTokenKeys,
  issuer: string,
  now: () => Date = () => new Date(),
): AccessTokens => {
  const header = b64url(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid: keys.kid }));

  const principalOf = (token: string): MemberPrincipal | null => {
    const parts = token.split('.');
    if (parts.length !== 3 || !parts.every(isB64url)) return null;
    const [head, body, signature] = parts as [string, string, string];
    let parsedHeader: unknown;
    let claims: Record<string, unknown>;
    try {
      parsedHeader = JSON.parse(fromB64url(head).toString('utf8'));
      claims = JSON.parse(fromB64url(body).toString('utf8')) as Record<string, unknown>;
    } catch {
      return null;
    }
    const h = parsedHeader as Record<string, unknown> | null;
    if (!h || h.alg !== 'EdDSA' || h.typ !== 'JWT' || h.kid !== keys.kid) return null;
    if (!verify(null, Buffer.from(`${head}.${body}`), keys.publicKey, fromB64url(signature))) {
      return null;
    }
    if (!claims || typeof claims !== 'object') return null;
    const { iss, sub, sid, iat, exp, ck } = claims;
    if (iss !== issuer) return null;
    if (typeof sub !== 'string' || !UUID.test(sub)) return null;
    if (typeof sid !== 'string' || !UUID.test(sid)) return null;
    if (!Number.isInteger(iat) || !Number.isInteger(exp)) return null;
    const at = Math.floor(now().getTime() / 1000);
    if ((exp as number) <= at) return null;
    if ((iat as number) > at + IAT_LEEWAY_SECONDS) return null;
    if ((exp as number) - (iat as number) > ACCESS_TOKEN_SECONDS) return null;
    // `ck` (P-0517): a token issued before the claim existed reads as `app`, for at most one
    // access-token lifetime; any other value is refused.
    if (ck !== undefined && ck !== 'web' && ck !== 'app') return null;
    const clientKind: ClientKind = ck === 'web' ? 'web' : 'app';
    return {
      memberId: sub,
      sessionId: sid,
      clientKind,
      expiresAt: new Date((exp as number) * 1000),
    };
  };

  return {
    issue({ memberId, sessionId, clientKind }) {
      const iat = Math.floor(now().getTime() / 1000);
      const exp = iat + ACCESS_TOKEN_SECONDS;
      const body = b64url(
        JSON.stringify({ iss: issuer, sub: memberId, sid: sessionId, ck: clientKind, iat, exp }),
      );
      const signature = sign(null, Buffer.from(`${header}.${body}`), keys.privateKey);
      return { token: `${header}.${body}.${b64url(signature)}`, expiresAt: new Date(exp * 1000) };
    },
    verify: (token) => Promise.resolve(principalOf(token)),
  };
};
