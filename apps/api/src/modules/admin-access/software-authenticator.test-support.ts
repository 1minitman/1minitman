import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

// A software WebAuthn authenticator for tests (MOD-01-API-04c): an ES256 key by default (or an
// ML-DSA-44 key, GAP-MOD01-23), attestation `none`, user verification set. It builds the browser library's JSON, so the tests run the real
// `@simplewebauthn/server` checks rather than a stub.

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');

/** The few CBOR forms WebAuthn needs: unsigned and negative ints, bytes, text, maps. */
const cbor = (value: unknown): Buffer => {
  const head = (major: number, n: number): Buffer => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    const b = Buffer.alloc(3);
    b[0] = (major << 5) | 25;
    b.writeUInt16BE(n, 1);
    return b;
  };
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (value instanceof Uint8Array) return Buffer.concat([head(2, value.length), value]);
  if (typeof value === 'string') {
    const text = Buffer.from(value, 'utf8');
    return Buffer.concat([head(3, text.length), text]);
  }
  if (value instanceof Map) {
    const parts = [head(5, value.size)];
    for (const [k, v] of value) parts.push(cbor(k), cbor(v));
    return Buffer.concat(parts);
  }
  throw new Error('unsupported CBOR value');
};

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

export interface SoftwareAuthenticator {
  credentialId: Uint8Array;
  /** Sets the counter the next assertion reports. */
  counter: number;
  /** Answers `startRegistration` for creation options. */
  register(options: { challenge: string }): object;
  /** Answers `startAuthentication` for request options. */
  assert(options: { challenge: string }, opts?: { userVerified?: boolean }): object;
}

export const softwareAuthenticator = (
  origin: string,
  algorithm: 'ES256' | 'ML-DSA-44' = 'ES256',
): SoftwareAuthenticator => {
  const rpId = new URL(origin).hostname;
  const rpIdHash = createHash('sha256').update(rpId).digest();
  const mlDsa = algorithm === 'ML-DSA-44';
  const { privateKey, publicKey } = mlDsa
    ? generateKeyPairSync('ml-dsa-44')
    : generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const credentialId = new Uint8Array(crypto.getRandomValues(new Uint8Array(32)));
  const jwk = (publicKey as KeyObject).export({ format: 'jwk' }) as Record<string, string>;
  const coseKey = mlDsa
    ? cbor(
        new Map<number, unknown>([
          [1, 7], // kty: AKP
          [3, -48], // alg: ML-DSA-44
          [-1, new Uint8Array(Buffer.from(jwk.pub!, 'base64url'))],
        ]),
      )
    : cbor(
        new Map<number, unknown>([
          [1, 2], // kty: EC2
          [3, -7], // alg: ES256
          [-1, 1], // crv: P-256
          [-2, new Uint8Array(Buffer.from(jwk.x!, 'base64url'))],
          [-3, new Uint8Array(Buffer.from(jwk.y!, 'base64url'))],
        ]),
      );
  const clientData = (type: string, challenge: string) =>
    Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }), 'utf8');
  const counterBytes = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };

  const self: SoftwareAuthenticator = {
    credentialId,
    counter: 0,
    register(options) {
      const idLength = Buffer.alloc(2);
      idLength.writeUInt16BE(credentialId.length);
      const authData = Buffer.concat([
        rpIdHash,
        Buffer.from([FLAG_UP | FLAG_UV | FLAG_AT]),
        counterBytes(self.counter),
        Buffer.alloc(16), // aaguid: none
        idLength,
        credentialId,
        coseKey,
      ]);
      const attestationObject = cbor(
        new Map<string, unknown>([
          ['fmt', 'none'],
          ['attStmt', new Map()],
          ['authData', new Uint8Array(authData)],
        ]),
      );
      return {
        id: b64url(credentialId),
        rawId: b64url(credentialId),
        type: 'public-key',
        response: {
          clientDataJSON: b64url(clientData('webauthn.create', options.challenge)),
          attestationObject: b64url(attestationObject),
          transports: ['internal'],
        },
        clientExtensionResults: {},
      };
    },
    assert(options, opts = {}) {
      const flags = FLAG_UP | (opts.userVerified === false ? 0 : FLAG_UV);
      const authData = Buffer.concat([rpIdHash, Buffer.from([flags]), counterBytes(self.counter)]);
      const cd = clientData('webauthn.get', options.challenge);
      const signed = Buffer.concat([authData, createHash('sha256').update(cd).digest()]);
      const signature = sign(mlDsa ? null : 'sha256', signed, privateKey);
      return {
        id: b64url(credentialId),
        rawId: b64url(credentialId),
        type: 'public-key',
        response: {
          clientDataJSON: b64url(cd),
          authenticatorData: b64url(authData),
          signature: b64url(signature),
        },
        clientExtensionResults: {},
      };
    },
  };
  return self;
};
