import { sha256Hex, signRequest, type SigningCredentials } from '@1minitman/storage';

/**
 * Data keys for dump encryption (TRX-011: "dumps are encrypted client-side with a KMS data key
 * before upload"). One fresh AES-256 key per dump; only its KMS-wrapped form is stored.
 */
export interface DataKeys {
  /** A new 32-byte key and its wrapped form. The caller zeroes `key` after use. */
  generate(): Promise<{ key: Uint8Array; wrapped: Uint8Array }>;
  /** The key inside a wrapped form (KMS Decrypt). */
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
    async generate() {
      const out = await call<GenerateDataKeyResponse>('GenerateDataKey', {
        KeyId: config.keyId,
        KeySpec: 'AES_256',
        EncryptionContext: BACKUP_ENCRYPTION_CONTEXT,
      });
      if (!out.CiphertextBlob || !out.Plaintext) throw new KmsError('KMS GenerateDataKey: no key');
      const key = new Uint8Array(Buffer.from(out.Plaintext, 'base64'));
      if (key.byteLength !== 32) throw new KmsError('KMS GenerateDataKey: key is not 32 bytes');
      return { key, wrapped: new Uint8Array(Buffer.from(out.CiphertextBlob, 'base64')) };
    },
    async unwrap(wrapped) {
      const out = await call<{ Plaintext?: string }>('Decrypt', {
        KeyId: config.keyId,
        CiphertextBlob: Buffer.from(wrapped).toString('base64'),
        EncryptionContext: BACKUP_ENCRYPTION_CONTEXT,
      });
      if (!out.Plaintext) throw new KmsError('KMS Decrypt: no key');
      return new Uint8Array(Buffer.from(out.Plaintext, 'base64'));
    },
  };
};
