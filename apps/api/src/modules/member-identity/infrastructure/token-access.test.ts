import { describe, expect, test } from 'bun:test';
import { createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import {
  ACCESS_TOKEN_SECONDS,
  AccessTokenKeyError,
  accessTokenIssuer,
  accessTokenKeysFromEnv,
  createAccessTokens,
  keyThumbprint,
  type AccessTokenKeys,
} from './token-access';

// Keys are generated here, at test time; none is kept in the repository.
const pemPair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    JWT_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    JWT_PUBLIC_KEY: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  };
};
const keysOf = (env = pemPair()) => accessTokenKeysFromEnv(env) as AccessTokenKeys;

const ISSUER = accessTokenIssuer('local');
const MEMBER = '01936f8e-0000-7000-8000-000000000001';
const SESSION = '01936f8e-0000-7000-8000-000000000002';
const T0 = new Date('2026-12-09T12:00:00.000Z');
const at = (seconds: number) => () => new Date(T0.getTime() + seconds * 1000);

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** A token signed with `key` from any header and claims, to reach each refusal. */
const forge = (key: KeyObject, header: unknown, claims: unknown) => {
  const signing = `${b64(header)}.${b64(claims)}`;
  return `${signing}.${sign(null, Buffer.from(signing), key).toString('base64url')}`;
};

describe('the key pair from the environment', () => {
  test('both empty is no key; one alone, a non-PEM, a non-Ed25519 or a mismatched pair throws', () => {
    expect(accessTokenKeysFromEnv({ JWT_PRIVATE_KEY: ' ', JWT_PUBLIC_KEY: '' })).toBeNull();
    const pair = pemPair();
    const other = pemPair();
    const cases = [
      { ...pair, JWT_PUBLIC_KEY: '' },
      { ...pair, JWT_PRIVATE_KEY: '' },
      { ...pair, JWT_PUBLIC_KEY: 'not a key' },
      { ...pair, JWT_PUBLIC_KEY: other.JWT_PUBLIC_KEY },
    ];
    const x = generateKeyPairSync('x25519');
    cases.push({
      JWT_PRIVATE_KEY: x.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      JWT_PUBLIC_KEY: x.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
    });
    for (const env of cases) expect(() => accessTokenKeysFromEnv(env)).toThrow(AccessTokenKeyError);
  });

  test('PEM written on one line with \\n is read', () => {
    const pair = pemPair();
    const oneLine = {
      JWT_PRIVATE_KEY: pair.JWT_PRIVATE_KEY.replace(/\n/g, '\\n'),
      JWT_PUBLIC_KEY: pair.JWT_PUBLIC_KEY.replace(/\n/g, '\\n'),
    };
    expect(accessTokenKeysFromEnv(oneLine)?.kid).toBe(keysOf(pair).kid);
  });

  test('the kid is the RFC 7638 thumbprint (RFC 8037 appendix A.3)', () => {
    const key = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo' },
      format: 'jwk',
    });
    expect(keyThumbprint(key)).toBe('kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k');
  });
});

describe('access tokens', () => {
  const keys = keysOf();

  test('a token verifies to its member, session and expiry for 15 minutes, then not', async () => {
    const issued = createAccessTokens(keys, ISSUER, at(0)).issue({
      memberId: MEMBER,
      sessionId: SESSION,
      clientKind: 'app',
    });
    expect(issued.expiresAt.getTime() - T0.getTime()).toBe(ACCESS_TOKEN_SECONDS * 1000);
    const [head, body] = issued.token.split('.');
    expect(JSON.parse(Buffer.from(head!, 'base64url').toString())).toEqual({
      alg: 'EdDSA',
      typ: 'JWT',
      kid: keys.kid,
    });
    expect(JSON.parse(Buffer.from(body!, 'base64url').toString())).toEqual({
      iss: ISSUER,
      sub: MEMBER,
      sid: SESSION,
      ck: 'app',
      iat: T0.getTime() / 1000,
      exp: T0.getTime() / 1000 + ACCESS_TOKEN_SECONDS,
    });
    const later = createAccessTokens(keys, ISSUER, at(ACCESS_TOKEN_SECONDS - 1));
    expect(await later.verify(issued.token)).toEqual({
      memberId: MEMBER,
      sessionId: SESSION,
      expiresAt: issued.expiresAt,
      clientKind: 'app',
    });
    const expired = createAccessTokens(keys, ISSUER, at(ACCESS_TOKEN_SECONDS));
    expect(await expired.verify(issued.token)).toBeNull();
  });

  test('another key, another environment or a changed token does not verify', async () => {
    const { token } = createAccessTokens(keys, ISSUER, at(0)).issue({
      memberId: MEMBER,
      sessionId: SESSION,
      clientKind: 'app',
    });
    expect(await createAccessTokens(keysOf(), ISSUER, at(0)).verify(token)).toBeNull();
    expect(
      await createAccessTokens(keys, accessTokenIssuer('staging'), at(0)).verify(token),
    ).toBeNull();
    const [head, body, signature] = token.split('.') as [string, string, string];
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString());
    const tampered = `${head}.${b64({ ...claims, sub: SESSION })}.${signature}`;
    const verifier = createAccessTokens(keys, ISSUER, at(0));
    for (const bad of [
      tampered,
      `${head}.${body}`,
      `${head}.${body}.${signature}.x`,
      'a.b.c',
      '',
      '***.*.*',
    ]) {
      expect(await verifier.verify(bad)).toBeNull();
    }
  });

  test('a token signed by the key but with a wrong header or claims is refused', async () => {
    const verifier = createAccessTokens(keys, ISSUER, at(0));
    const iat = T0.getTime() / 1000;
    const header = { alg: 'EdDSA', typ: 'JWT', kid: keys.kid };
    const claims = { iss: ISSUER, sub: MEMBER, sid: SESSION, iat, exp: iat + 60 };
    expect(await verifier.verify(forge(keys.privateKey, header, claims))).not.toBeNull();
    const refused: [unknown, unknown][] = [
      [{ ...header, alg: 'none' }, claims],
      [{ ...header, typ: 'at+jwt' }, claims],
      [{ ...header, kid: 'other' }, claims],
      [null, claims],
      [header, null],
      [header, { ...claims, sub: 'not-a-uuid' }],
      [header, { ...claims, sid: 7 }],
      [header, { ...claims, iat: 'now' }],
      [header, { ...claims, exp: iat + 60.5 }],
      // Issued in the future, past the leeway.
      [header, { ...claims, iat: iat + 120, exp: iat + 180 }],
      // Longer than 15 minutes.
      [header, { ...claims, exp: iat + ACCESS_TOKEN_SECONDS + 1 }],
      // A client kind other than web or app (P-0517).
      [header, { ...claims, ck: 'admin' }],
      [header, { ...claims, ck: 7 }],
      [header, { ...claims, ck: null }],
    ];
    for (const [h, c] of refused) {
      expect(await verifier.verify(forge(keys.privateKey, h, c))).toBeNull();
    }
    const notJson = `${Buffer.from('{').toString('base64url')}.${b64(claims)}.AAAA`;
    expect(await verifier.verify(notJson)).toBeNull();
  });

  test("P-0517: ck carries the session's client kind; a token without it reads as app", async () => {
    const tokens = createAccessTokens(keys, ISSUER, at(0));
    const web = tokens.issue({ memberId: MEMBER, sessionId: SESSION, clientKind: 'web' });
    const [, body] = web.token.split('.');
    expect(JSON.parse(Buffer.from(body!, 'base64url').toString())).toMatchObject({ ck: 'web' });
    expect(await tokens.verify(web.token)).toMatchObject({ clientKind: 'web' });
    expect(
      await tokens.verify(
        tokens.issue({ memberId: MEMBER, sessionId: SESSION, clientKind: 'app' }).token,
      ),
    ).toMatchObject({ clientKind: 'app' });
    // Issued before the claim existed (at most one access-token lifetime after the deploy).
    const iat = T0.getTime() / 1000;
    const header = { alg: 'EdDSA', typ: 'JWT', kid: keys.kid };
    const old = forge(keys.privateKey, header, {
      iss: ISSUER,
      sub: MEMBER,
      sid: SESSION,
      iat,
      exp: iat + 60,
    });
    expect(await tokens.verify(old)).toMatchObject({ clientKind: 'app' });
  });
});
