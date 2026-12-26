import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { createKmsDataKeyClient, type KmsConfig } from './kms';

/*
 * Field encryption of `_enc` columns (TRX-057 as amended 29 Nov 2026, 1MM-ADR-0083): AES-256-GCM
 * with a data key wrapped by KMS in production and by a local master key before it. One shared
 * helper; MOD-01-API-04 is its first writer (the TOTP secret of `admin_mfa_factors`). Moved here
 * from `apps/api/src/platform/crypto` unchanged (MOD-11-followup-field-cipher, GAP-MOD11-13), so the
 * worker opens what the API seals.
 *
 * Stored form (**Recommendation**, GAP-MOD01-15: TRX-057 gives `version ‖ key id ‖ nonce ‖
 * ciphertext ‖ tag` but no place for the wrapped data key, and no table holds one):
 *
 *     version       1 byte, 0x01
 *     key id        8 bytes: SHA-256("<mode>:" ‖ master key or KMS key id), first 8 bytes
 *     wrapped len   2 bytes, big endian
 *     wrapped key   the data key as the key source wrapped it
 *     nonce         12 bytes
 *     ciphertext    as long as the plaintext
 *     tag           16 bytes
 *
 * Everything before the nonce, plus the column name and the row id (each length-prefixed), is
 * the AAD: a value copied
 * into another column or another row (one admin's TOTP secret into another's), or a header
 * edited, fails to decrypt. The key id names the key that wrapped the data
 * key, so values wrapped locally can be found and re-wrapped when production moves to KMS.
 */

export const FIELD_CIPHER_VERSION = 0x01;
const KEY_ID_BYTES = 8;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const DATA_KEY_BYTES = 32;
const HEADER_BYTES = 1 + KEY_ID_BYTES + 2;

/**
 * **Recommendation** (GAP-MOD01-15): how long one data key encrypts new values and an unwrapped
 * key stays in memory ("cached briefly", TRX-057). Five minutes keeps KMS calls to a few per hour
 * per replica.
 */
export const DATA_KEY_TTL_MS = 5 * 60_000;
const UNWRAP_CACHE_MAX = 256;

export type FieldKeyMode = 'local' | 'kms';

/** Where data keys come from. `keyId` is the 8-byte id written into every value. */
export interface FieldKeySource {
  readonly mode: FieldKeyMode;
  readonly keyId: Uint8Array;
  generate(): Promise<{ key: Uint8Array; wrapped: Uint8Array }>;
  unwrap(wrapped: Uint8Array): Promise<Uint8Array>;
}

export class FieldEncryptionError extends Error {
  override readonly name: string = 'FieldEncryptionError';
}

/** No key source is configured: writes and reads of `_enc` columns refuse (fail closed). */
export class FieldEncryptionUnavailableError extends FieldEncryptionError {
  override readonly name = 'FieldEncryptionUnavailableError';
}

const keyIdOf = (mode: FieldKeyMode, material: Uint8Array | string) =>
  new Uint8Array(
    createHash('sha256').update(`${mode}:`).update(material).digest().subarray(0, KEY_ID_BYTES),
  );

const LOCAL_WRAP_AAD = Buffer.from('1minitman field data key v1');

/**
 * Before production: data keys wrapped with AES-256-GCM under the local master key
 * (`FIELD_ENCRYPTION_KEY`, 32 bytes). Wrapped form: nonce (12) ‖ sealed key (32) ‖ tag (16).
 */
export const localMasterKeySource = (masterKey: Uint8Array): FieldKeySource => {
  if (masterKey.byteLength !== DATA_KEY_BYTES) {
    throw new FieldEncryptionError('FIELD_ENCRYPTION_KEY must be 32 bytes');
  }
  const master = Buffer.from(masterKey);
  return {
    mode: 'local',
    keyId: keyIdOf('local', master),
    generate() {
      const key = new Uint8Array(randomBytes(DATA_KEY_BYTES));
      const nonce = randomBytes(NONCE_BYTES);
      const cipher = createCipheriv('aes-256-gcm', master, nonce).setAAD(LOCAL_WRAP_AAD);
      const sealed = Buffer.concat([cipher.update(key), cipher.final(), cipher.getAuthTag()]);
      return Promise.resolve({ key, wrapped: new Uint8Array(Buffer.concat([nonce, sealed])) });
    },
    unwrap(wrapped) {
      if (wrapped.byteLength !== NONCE_BYTES + DATA_KEY_BYTES + TAG_BYTES) {
        return Promise.reject(new FieldEncryptionError('wrapped key has the wrong length'));
      }
      const buf = Buffer.from(wrapped);
      const decipher = createDecipheriv('aes-256-gcm', master, buf.subarray(0, NONCE_BYTES))
        .setAAD(LOCAL_WRAP_AAD)
        .setAuthTag(buf.subarray(buf.byteLength - TAG_BYTES));
      try {
        const key = Buffer.concat([
          decipher.update(buf.subarray(NONCE_BYTES, buf.byteLength - TAG_BYTES)),
          decipher.final(),
        ]);
        return Promise.resolve(new Uint8Array(key));
      } catch {
        return Promise.reject(new FieldEncryptionError('wrapped key does not open'));
      }
    },
  };
};

/** The purpose bound into every field data key at KMS. */
export const FIELD_ENCRYPTION_CONTEXT = { purpose: 'fields' } as const;

// A single-region key id is a UUID; a multi-region key id is `mrk-` and 32 hex digits.
const KMS_KEY_ARN = /^arn:aws[a-z-]*:kms:[a-z0-9-]+:\d{12}:key\/([0-9a-f-]{36}|mrk-[0-9a-f]{32})$/;

/**
 * Data keys from KMS `GenerateDataKey`, bound to `purpose=fields`. The key must be given as its
 * full ARN: a key id, an ARN and an alias of one key would otherwise give three key ids.
 */
export const kmsFieldKeySource = (config: KmsConfig): FieldKeySource => {
  if (!KMS_KEY_ARN.test(config.keyId)) {
    throw new FieldEncryptionError('AWS_KMS_KEY_ID must be the key ARN for field encryption');
  }
  return {
    mode: 'kms',
    keyId: keyIdOf('kms', config.keyId),
    ...createKmsDataKeyClient(config, FIELD_ENCRYPTION_CONTEXT),
  };
};

export interface FieldCipher {
  /**
   * Seals `plaintext` for one row of one column (`admin_mfa_factors.totp_secret_enc` and the
   * row's id), so it opens there and nowhere else.
   */
  encrypt(column: string, rowId: string, plaintext: Uint8Array): Promise<Uint8Array>;
  /** Opens a value sealed for the same column and row; throws on any change. */
  decrypt(column: string, rowId: string, sealed: Uint8Array): Promise<Uint8Array>;
}

const describe = (error: unknown) => (error instanceof Error ? error.name : 'unknown');
const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.byteLength === b.byteLength && Buffer.from(a).equals(Buffer.from(b));

export const createFieldCipher = (
  source: FieldKeySource | null,
  now: () => number = Date.now,
): FieldCipher => {
  let current: { key: Uint8Array; wrapped: Uint8Array; until: number } | null = null;
  const opened = new Map<string, { key: Uint8Array; until: number }>();

  const need = () => {
    if (!source) throw new FieldEncryptionUnavailableError('field encryption is not configured');
    return source;
  };

  const dataKey = async (keys: FieldKeySource) => {
    if (current && current.until > now()) return current;
    // The old key is not zeroed: an encrypt that took it a moment ago may still be using it.
    const fresh = await keys.generate().catch((error: unknown) => {
      throw new FieldEncryptionError(`data key not available: ${describe(error)}`);
    });
    current = { ...fresh, until: now() + DATA_KEY_TTL_MS };
    return current;
  };

  const unwrapped = async (keys: FieldKeySource, wrapped: Uint8Array) => {
    const id = toHex(wrapped);
    const hit = opened.get(id);
    if (hit && hit.until > now()) return hit.key;
    const key = await keys.unwrap(wrapped).catch((error: unknown) => {
      // KMS down, a timeout or a key that does not open: one error type for callers.
      if (error instanceof FieldEncryptionError) throw error;
      throw new FieldEncryptionError(`data key not available: ${describe(error)}`);
    });
    if (opened.size >= UNWRAP_CACHE_MAX) {
      const oldest = opened.keys().next().value;
      // Dropped, not zeroed: a decrypt may still hold it.
      if (oldest !== undefined) opened.delete(oldest);
    }
    opened.set(id, { key, until: now() + DATA_KEY_TTL_MS });
    return key;
  };

  // Column and row are each length-prefixed, so no pair of values can read as another pair.
  const aad = (header: Uint8Array, column: string, rowId: string) => {
    const part = (value: string) => {
      const bytes = Buffer.from(value, 'utf8');
      const length = Buffer.alloc(2);
      length.writeUInt16BE(bytes.byteLength);
      return Buffer.concat([length, bytes]);
    };
    return Buffer.concat([header, part(column), part(rowId)]);
  };
  const binding = (column: string, rowId: string) => {
    if (!column || !rowId) throw new FieldEncryptionError('a value is bound to a column and a row');
  };

  return {
    async encrypt(column, rowId, plaintext) {
      const keys = need();
      binding(column, rowId);
      const { key, wrapped } = await dataKey(keys);
      const header = Buffer.alloc(HEADER_BYTES);
      header.writeUInt8(FIELD_CIPHER_VERSION, 0);
      Buffer.from(keys.keyId).copy(header, 1);
      header.writeUInt16BE(wrapped.byteLength, 1 + KEY_ID_BYTES);
      const prefix = Buffer.concat([header, wrapped]);
      const nonce = randomBytes(NONCE_BYTES);
      const cipher = createCipheriv('aes-256-gcm', key, nonce).setAAD(aad(prefix, column, rowId));
      const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      return new Uint8Array(Buffer.concat([prefix, nonce, body, cipher.getAuthTag()]));
    },
    async decrypt(column, rowId, sealed) {
      const keys = need();
      binding(column, rowId);
      const buf = Buffer.from(sealed);
      if (buf.byteLength < HEADER_BYTES + NONCE_BYTES + TAG_BYTES) {
        throw new FieldEncryptionError('value is too short');
      }
      if (buf.readUInt8(0) !== FIELD_CIPHER_VERSION) {
        throw new FieldEncryptionError('unknown field cipher version');
      }
      const keyId = buf.subarray(1, 1 + KEY_ID_BYTES);
      if (!sameBytes(keyId, keys.keyId)) {
        // Wrapped by another key (another environment, or local before the move to KMS).
        throw new FieldEncryptionError(`value was wrapped by key ${toHex(keyId)}`);
      }
      const wrappedLength = buf.readUInt16BE(1 + KEY_ID_BYTES);
      const prefixEnd = HEADER_BYTES + wrappedLength;
      if (buf.byteLength < prefixEnd + NONCE_BYTES + TAG_BYTES) {
        throw new FieldEncryptionError('value is too short');
      }
      const key = await unwrapped(keys, buf.subarray(HEADER_BYTES, prefixEnd));
      const nonce = buf.subarray(prefixEnd, prefixEnd + NONCE_BYTES);
      const decipher = createDecipheriv('aes-256-gcm', key, nonce)
        .setAAD(aad(buf.subarray(0, prefixEnd), column, rowId))
        .setAuthTag(buf.subarray(buf.byteLength - TAG_BYTES));
      try {
        return new Uint8Array(
          Buffer.concat([
            decipher.update(buf.subarray(prefixEnd + NONCE_BYTES, buf.byteLength - TAG_BYTES)),
            decipher.final(),
          ]),
        );
      } catch {
        throw new FieldEncryptionError('value does not open');
      }
    },
  };
};

export interface FieldEncryptionEnv {
  APP_ENV: string;
  FIELD_ENCRYPTION_KEY: string;
  AWS_REGION: string;
  AWS_ACCESS_KEY_ID: string;
  AWS_SECRET_ACCESS_KEY: string;
  AWS_KMS_KEY_ID: string;
}

/**
 * The key source for this environment, or null when none is configured (writes then refuse).
 * Production takes KMS only and refuses the local master key (1MM-ADR-0083 decision 2); the env
 * schema already refuses `FIELD_ENCRYPTION_KEY` there, and this checks again. Before production
 * the local key is used when set; otherwise KMS when configured, so KMS can be proven on staging
 * before go-live.
 */
export const fieldKeySourceFromEnv = (
  env: FieldEncryptionEnv,
  options: Pick<KmsConfig, 'timeoutMs'> = {},
): FieldKeySource | null => {
  const kmsConfigured = Boolean(
    env.AWS_KMS_KEY_ID && env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY,
  );
  const kms = () =>
    kmsFieldKeySource({
      region: env.AWS_REGION,
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
      keyId: env.AWS_KMS_KEY_ID,
      // A reader of `vendors.aws.timeout_ms` where the caller has one (P-1005, TRX-781).
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
  if (env.APP_ENV === 'production') {
    if (env.FIELD_ENCRYPTION_KEY) {
      throw new FieldEncryptionError('FIELD_ENCRYPTION_KEY is refused in production; use KMS');
    }
    return kmsConfigured ? kms() : null;
  }
  if (env.FIELD_ENCRYPTION_KEY) {
    return localMasterKeySource(new Uint8Array(Buffer.from(env.FIELD_ENCRYPTION_KEY, 'base64')));
  }
  return kmsConfigured ? kms() : null;
};
