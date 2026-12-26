import { sha256Hex, signRequest, type SigningCredentials } from './sigv4';

/**
 * AWS KMS data keys through the JSON API, signed with the shared SigV4 signer (service `kms`).
 * Used by the backup worker (TRX-011, `backups.dump`) and the API's field encryption (TRX-057,
 * 1MM-ADR-0083) in production. The encryption context is bound into every key: Decrypt fails
 * without it, so a key made for one purpose cannot be unwrapped by a caller asking for another.
 */

/**
 * **Recommendation** (GAP-MOD00-40): the timeout of one KMS call when no `timeoutMs` is given;
 * `vendors.aws.timeout_ms` is seeded at the same value (P-1005, TRX-781; migration 0293).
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
  /**
   * The timeout of one call, or a reader of `vendors.aws.timeout_ms` asked on every call (P-1005,
   * TRX-781); `DEFAULT_KMS_TIMEOUT_MS` when absent.
   */
  timeoutMs?: number | (() => Promise<number>);
  now?: () => Date;
  fetch?: typeof fetch;
}

export class KmsError extends Error {
  override readonly name = 'KmsError';
}

/** A fresh 32-byte key and its wrapped form; the caller zeroes `key` after use. */
export interface KmsDataKey {
  key: Uint8Array;
  wrapped: Uint8Array;
}

export interface KmsDataKeyClient {
  generate(): Promise<KmsDataKey>;
  unwrap(wrapped: Uint8Array): Promise<Uint8Array>;
}

const DATA_KEY_BYTES = 32;

export const createKmsDataKeyClient = (
  config: KmsConfig,
  encryptionContext: Readonly<Record<string, string>>,
): KmsDataKeyClient => {
  const credentials: SigningCredentials = {
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    region: config.region,
    service: 'kms',
  };
  const url = new URL(config.endpoint ?? `https://kms.${config.region}.amazonaws.com/`);
  const now = config.now ?? (() => new Date());
  const doFetch = config.fetch ?? fetch;
  const timeoutOf = async (): Promise<number> =>
    typeof config.timeoutMs === 'function'
      ? config.timeoutMs()
      : (config.timeoutMs ?? DEFAULT_KMS_TIMEOUT_MS);

  const call = async <T>(action: 'GenerateDataKey' | 'Decrypt', body: object): Promise<T> => {
    const timeoutMs = await timeoutOf();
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
      signal: AbortSignal.timeout(timeoutMs),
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

  const plaintextOf = (value: string) => {
    const decoded = Buffer.from(value, 'base64');
    const key = new Uint8Array(decoded);
    decoded.fill(0);
    return key;
  };

  return {
    async generate() {
      const out = await call<{ CiphertextBlob?: string; Plaintext?: string }>('GenerateDataKey', {
        KeyId: config.keyId,
        KeySpec: 'AES_256',
        EncryptionContext: encryptionContext,
      });
      if (!out.CiphertextBlob || !out.Plaintext) throw new KmsError('KMS GenerateDataKey: no key');
      const key = plaintextOf(out.Plaintext);
      if (key.byteLength !== DATA_KEY_BYTES) {
        key.fill(0);
        throw new KmsError('KMS GenerateDataKey: key is not 32 bytes');
      }
      return { key, wrapped: new Uint8Array(Buffer.from(out.CiphertextBlob, 'base64')) };
    },
    async unwrap(wrapped) {
      const out = await call<{ Plaintext?: string }>('Decrypt', {
        KeyId: config.keyId,
        CiphertextBlob: Buffer.from(wrapped).toString('base64'),
        EncryptionContext: encryptionContext,
      });
      if (!out.Plaintext) throw new KmsError('KMS Decrypt: no key');
      return plaintextOf(out.Plaintext);
    },
  };
};
