import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
  randomBytes,
} from 'node:crypto';
import { sha256Hex, signRequest, type SigningCredentials } from '@1minitman/storage';

/**
 * How a dump's data key is wrapped (TRX-011 as amended by the owner on 29 Nov 2026,
 * 1MM-ADR-0082): `keypair` before production (no cost, no cloud account), `kms` in production.
 * The envelope header records the mode, so a restore never feeds one kind to the other.
 */
export const KEY_MODES = ['keypair', 'kms'] as const;
export type KeyMode = (typeof KEY_MODES)[number];

/**
 * Data keys for dump encryption (TRX-011: dumps are encrypted client-side before upload). One
 * fresh AES-256 key per dump; only its wrapped form is stored.
 */
export interface DataKeys {
  /** Written into the envelope header; a restore refuses a dump of the other mode. */
  readonly mode: KeyMode;
  /**
   * `keypair` mode: the hex key id of the public key dumps are sealed to (`backup:keygen` prints
   * it), logged with each dump so a wrong `BACKUP_PUBLIC_KEY` is seen before a restore needs it.
   */
  readonly keyId?: string;
  /** A new 32-byte key and its wrapped form. The caller zeroes `key` after use. */
  generate(): Promise<{ key: Uint8Array; wrapped: Uint8Array }>;
  /** The key inside a wrapped form (KMS Decrypt, or the private key of the pair). */
  unwrap(wrapped: Uint8Array): Promise<Uint8Array>;
}

/**
 * Bound into every data key; Decrypt fails without it, and CloudTrail records it. A key wrapped
 * for backups cannot be unwrapped by a caller asking for anything else.
 */
export const BACKUP_ENCRYPTION_CONTEXT = { purpose: 'backups.dump' } as const;

/**
 * **Recommendation** (GAP-MOD00-40): the timeout of one KMS call, the storage default of
 * GAP-MOD00-38 until a `vendors.aws.timeout_ms` config key exists.
 */
export const DEFAULT_KMS_TIMEOUT_MS = 5000;

export interface KmsConfig {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Key id or ARN (`AWS_KMS_KEY_ID`). */
  keyId: string;
  /** `https://kms.<region>.amazonaws.com` unless given; tests point it at a fake. */
  endpoint?: string;
  timeoutMs?: number;
  now?: () => Date;
  fetch?: typeof fetch;
}

export class KmsError extends Error {
  override readonly name = 'KmsError';
}

interface GenerateDataKeyResponse {
  CiphertextBlob?: string;
  Plaintext?: string;
}

/** AWS KMS through its JSON API, signed with the shared SigV4 signer (service `kms`). */
export const createKmsDataKeys = (config: KmsConfig): DataKeys => {
  const credentials: SigningCredentials = {
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    region: config.region,
    service: 'kms',
  };
  const url = new URL(config.endpoint ?? `https://kms.${config.region}.amazonaws.com/`);
  const now = config.now ?? (() => new Date());
  const doFetch = config.fetch ?? fetch;

  const call = async <T>(action: 'GenerateDataKey' | 'Decrypt', body: object): Promise<T> => {
    const payload = JSON.stringify(body);
    const headers = signRequest(credentials, {
      method: 'POST',
      url,
      headers: {
        'content-type': 'application/x-amz-json-1.1',
        'x-amz-target': `TrentService.${action}`,
      },
      payloadHash: sha256Hex(payload),
      now: now(),
    });
    const res = await doFetch(url, {
      method: 'POST',
      headers,
      body: payload,
      signal: AbortSignal.timeout(config.timeoutMs ?? DEFAULT_KMS_TIMEOUT_MS),
    });
    const text = await res.text();
    if (!res.ok) {
      // The error type only (`AccessDeniedException`, ...): the message can quote the key ARN.
      let type = 'unknown';
      try {
        type = String((JSON.parse(text) as { __type?: string }).__type ?? type)
          .split('#')
          .pop()!;
      } catch {
        // not JSON
      }
      throw new KmsError(`KMS ${action} answered ${res.status} (${type})`);
    }
    return JSON.parse(text) as T;
  };

  return {
    mode: 'kms',
    async generate() {
      const out = await call<GenerateDataKeyResponse>('GenerateDataKey', {
        KeyId: config.keyId,
        KeySpec: 'AES_256',
        EncryptionContext: BACKUP_ENCRYPTION_CONTEXT,
      });
      if (!out.CiphertextBlob || !out.Plaintext) throw new KmsError('KMS GenerateDataKey: no key');
      const decoded = Buffer.from(out.Plaintext, 'base64');
      const key = new Uint8Array(decoded);
      decoded.fill(0);
      if (key.byteLength !== 32) {
        key.fill(0);
        throw new KmsError('KMS GenerateDataKey: key is not 32 bytes');
      }
      return { key, wrapped: new Uint8Array(Buffer.from(out.CiphertextBlob, 'base64')) };
    },
    async unwrap(wrapped) {
      const out = await call<{ Plaintext?: string }>('Decrypt', {
        KeyId: config.keyId,
        CiphertextBlob: Buffer.from(wrapped).toString('base64'),
        EncryptionContext: BACKUP_ENCRYPTION_CONTEXT,
      });
      if (!out.Plaintext) throw new KmsError('KMS Decrypt: no key');
      const decoded = Buffer.from(out.Plaintext, 'base64');
      const key = new Uint8Array(decoded);
      decoded.fill(0);
      return key;
    },
  };
};

// ---- Key pair (before production) -------------------------------------------------------------
//
// Each dump's data key is sealed to an X25519 public key, as in ECIES / HPKE base mode: an
// ephemeral X25519 key pair per dump, ECDH with the recipient public key, HKDF-SHA256 (salt =
// ephemeral public key ‖ recipient public key, info bound to `backups.dump`) to a key-encryption
// key, and AES-256-GCM over the data key. The worker holds the public key only, so a worker (or
// its host) that leaks cannot read an old dump; the private key is kept offline by the owner and
// given only to the restore runbook (`src/cli/restore-dump.ts`).
//
// Wrapped form (**Recommendation**, 1MM-ADR-0082; no source fixes one), 101 bytes:
//
//     version        1 byte, 0x01
//     key id         8 bytes, the first bytes of SHA-256(recipient public key)
//     ephemeral pub  32 bytes
//     nonce          12 bytes
//     sealed key     32 bytes ‖ 16-byte tag; version, key id and ephemeral pub are the AAD

const KEYPAIR_WRAP_VERSION = 0x01;
const RAW_KEY_BYTES = 32;
const KEY_ID_BYTES = 8;
const WRAP_NONCE_BYTES = 12;
const WRAP_TAG_BYTES = 16;
const DATA_KEY_BYTES = 32;
export const KEYPAIR_WRAPPED_BYTES =
  1 + KEY_ID_BYTES + RAW_KEY_BYTES + WRAP_NONCE_BYTES + DATA_KEY_BYTES + WRAP_TAG_BYTES;
const HKDF_INFO = Buffer.from(
  `1minitman x25519 data key v1 purpose=${BACKUP_ENCRYPTION_CONTEXT.purpose}`,
);

/** DER prefixes of an X25519 SubjectPublicKeyInfo and PKCS #8 private key (RFC 8410). */
const SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');

export class KeyPairError extends Error {
  override readonly name: string = 'KeyPairError';
}

/** Unwrapping a key-pair dump needs the private key, which the worker never has. */
export class PrivateKeyMissingError extends KeyPairError {
  override readonly name = 'PrivateKeyMissingError';
}

const rawPublic = (key: KeyObject) =>
  Buffer.from(key.export({ format: 'der', type: 'spki' })).subarray(SPKI_PREFIX.byteLength);

/** First 8 bytes of SHA-256 of the raw public key: names a key pair and reveals nothing. */
export const keyIdOf = (rawPublicKey: Uint8Array) =>
  createHash('sha256').update(rawPublicKey).digest().subarray(0, KEY_ID_BYTES);

const rawFromText = (text: string, what: string) => {
  const raw = Buffer.from(text.replace(/\s+/g, ''), 'base64');
  if (raw.byteLength !== RAW_KEY_BYTES) {
    throw new KeyPairError(`${what} is not an X25519 key (base64 of 32 bytes, or PEM)`);
  }
  return raw;
};

const isX25519 = (key: KeyObject) => key.asymmetricKeyType === 'x25519';

/** An X25519 public key from base64 of its 32 raw bytes or from a PEM `PUBLIC KEY`. */
export const parsePublicKey = (text: string): KeyObject => {
  const what = 'BACKUP_PUBLIC_KEY';
  try {
    // A PEM private key would also yield a public key here; refuse it, so the worker never
    // holds the private half by mistake.
    const key = text.includes('-----BEGIN')
      ? text.includes('PRIVATE')
        ? undefined
        : createPublicKey(text)
      : createPublicKey({
          key: Buffer.concat([SPKI_PREFIX, rawFromText(text, what)]),
          format: 'der',
          type: 'spki',
        });
    if (key && isX25519(key)) return key;
  } catch (error) {
    if (error instanceof KeyPairError) throw error;
  }
  throw new KeyPairError(`${what} is not an X25519 public key (base64 of 32 bytes, or PEM)`);
};

/** An X25519 private key from base64 of its 32 raw bytes or from a PEM `PRIVATE KEY`. */
export const parsePrivateKey = (text: string): KeyObject => {
  const what = 'BACKUP_PRIVATE_KEY';
  try {
    const key = text.includes('-----BEGIN')
      ? createPrivateKey(text)
      : createPrivateKey({
          key: Buffer.concat([PKCS8_PREFIX, rawFromText(text, what)]),
          format: 'der',
          type: 'pkcs8',
        });
    if (isX25519(key)) return key;
  } catch (error) {
    if (error instanceof KeyPairError) throw error;
  }
  throw new KeyPairError(`${what} is not an X25519 private key (base64 of 32 bytes, or PEM)`);
};

/** A new key pair as base64 of the raw 32-byte keys, with its key id (`backup:keygen`). */
export const generateKeyPairText = () => {
  const pair = generateKeyPairSync('x25519');
  const publicRaw = rawPublic(pair.publicKey);
  const privateRaw = Buffer.from(pair.privateKey.export({ format: 'der', type: 'pkcs8' })).subarray(
    PKCS8_PREFIX.byteLength,
  );
  return {
    publicKey: publicRaw.toString('base64'),
    privateKey: privateRaw.toString('base64'),
    keyId: keyIdOf(publicRaw).toString('hex'),
  };
};

const keyEncryptionKey = (shared: Buffer, ephemeral: Buffer, recipient: Buffer) => {
  const kek = new Uint8Array(
    hkdfSync('sha256', shared, Buffer.concat([ephemeral, recipient]), HKDF_INFO, 32),
  );
  shared.fill(0);
  return kek;
};

/**
 * Data keys sealed to an X25519 key pair. The worker passes `publicKey` only and can generate
 * but never unwrap; the restore runbook passes `privateKey` (the public key is derived from it).
 * Given both, they must be one pair.
 */
export const createKeyPairDataKeys = (config: {
  publicKey?: string;
  privateKey?: string;
}): DataKeys => {
  const privateKey = config.privateKey ? parsePrivateKey(config.privateKey) : undefined;
  const derived = privateKey ? createPublicKey(privateKey) : undefined;
  const publicKey = config.publicKey ? parsePublicKey(config.publicKey) : derived;
  if (!publicKey)
    throw new KeyPairError('a key pair needs BACKUP_PUBLIC_KEY or BACKUP_PRIVATE_KEY');
  const recipient = rawPublic(publicKey);
  if (derived && !rawPublic(derived).equals(recipient)) {
    throw new KeyPairError('BACKUP_PUBLIC_KEY and BACKUP_PRIVATE_KEY are not one key pair');
  }
  const keyId = keyIdOf(recipient);

  return {
    mode: 'keypair',
    keyId: keyId.toString('hex'),
    generate() {
      const random = randomBytes(DATA_KEY_BYTES);
      const key = new Uint8Array(random);
      random.fill(0);
      const ephemeral = generateKeyPairSync('x25519');
      const ephemeralRaw = rawPublic(ephemeral.publicKey);
      const kek = keyEncryptionKey(
        diffieHellman({ privateKey: ephemeral.privateKey, publicKey }),
        ephemeralRaw,
        recipient,
      );
      try {
        const nonce = randomBytes(WRAP_NONCE_BYTES);
        const aad = Buffer.concat([Buffer.from([KEYPAIR_WRAP_VERSION]), keyId, ephemeralRaw]);
        const cipher = createCipheriv('aes-256-gcm', kek, nonce);
        cipher.setAAD(aad);
        const sealed = Buffer.concat([cipher.update(key), cipher.final(), cipher.getAuthTag()]);
        return Promise.resolve({
          key,
          wrapped: new Uint8Array(Buffer.concat([aad, nonce, sealed])),
        });
      } catch (error) {
        key.fill(0);
        throw error;
      } finally {
        kek.fill(0);
      }
    },
    unwrap(wrapped) {
      if (!privateKey) {
        return Promise.reject(
          new PrivateKeyMissingError(
            'unwrapping a key-pair dump needs BACKUP_PRIVATE_KEY (held offline; the worker has the public key only)',
          ),
        );
      }
      const data = Buffer.from(wrapped);
      if (data.byteLength !== KEYPAIR_WRAPPED_BYTES || data[0] !== KEYPAIR_WRAP_VERSION) {
        return Promise.reject(new KeyPairError('not a key-pair wrapped data key'));
      }
      let at = 1;
      const wrappedFor = data.subarray(at, (at += KEY_ID_BYTES));
      if (!wrappedFor.equals(keyId)) {
        return Promise.reject(
          new KeyPairError(
            `the dump was wrapped for key ${wrappedFor.toString('hex')}, not for this private key (${keyId.toString('hex')})`,
          ),
        );
      }
      const ephemeralRaw = data.subarray(at, (at += RAW_KEY_BYTES));
      const aad = data.subarray(0, at);
      const nonce = data.subarray(at, (at += WRAP_NONCE_BYTES));
      const sealed = data.subarray(at);
      let kek: Uint8Array | undefined;
      try {
        const ephemeral = createPublicKey({
          key: Buffer.concat([SPKI_PREFIX, ephemeralRaw]),
          format: 'der',
          type: 'spki',
        });
        kek = keyEncryptionKey(
          diffieHellman({ privateKey, publicKey: ephemeral }),
          ephemeralRaw,
          recipient,
        );
        const decipher = createDecipheriv('aes-256-gcm', kek, nonce);
        decipher.setAAD(aad);
        decipher.setAuthTag(sealed.subarray(DATA_KEY_BYTES));
        // The plaintext is released only after the tag checks; the buffers it passed through
        // are zeroed, so only the returned copy (zeroed by the caller) holds the key.
        const opened = decipher.update(sealed.subarray(0, DATA_KEY_BYTES));
        try {
          decipher.final();
          return Promise.resolve(new Uint8Array(opened));
        } finally {
          opened.fill(0);
        }
      } catch {
        return Promise.reject(
          new KeyPairError(
            'key-pair wrapped data key failed authentication (altered or wrong key)',
          ),
        );
      } finally {
        kek?.fill(0);
      }
    },
  };
};
