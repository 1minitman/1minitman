import { createHash } from 'node:crypto';
import { ProblemError } from '../errors';
import { withOutboundTimeout } from '../outbound';
import {
  assertExpiry,
  assertObjectKey,
  assertUploadDeclaration,
  DEFAULT_DOWNLOAD_URL_SECONDS,
  DEFAULT_UPLOAD_URL_SECONDS,
  DIGEST_HEAD_BYTES,
  type Bucket,
  type ObjectDigest,
  type ObjectRef,
  type ObjectStorage,
} from './port';
import {
  CREATE_ONLY_HEADER,
  objectPath,
  presignUrl,
  SIGV4_MAX_EXPIRES_SECONDS,
  signRequest,
  trimTrailingSlashes,
  type SigningCredentials,
} from '@1minitman/storage';

/**
 * The timeout of a server-side storage call when `vendors.r2.timeout_ms` cannot be read
 * (GAP-MOD00-38; GAP-STD16-02's proposed default, seeded at the same value by migration 0281).
 */
export const DEFAULT_STORAGE_TIMEOUT_MS = 5000;
/**
 * **Recommendation** (GAP-MOD04-11): the timeout of `digest`, which reads a whole object of up to
 * 100 MB. One minute covers that at about 15 Mbit/s between the API and R2.
 */
export const DEFAULT_DIGEST_TIMEOUT_MS = 60_000;

export interface R2StorageConfig {
  /** `https://<account-id>.r2.cloudflarestorage.com`, or the local stand-in's address. */
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Real bucket name for each logical bucket. */
  buckets: Record<Bucket, string>;
  /**
   * The timeout of one call, or a reader of `vendors.r2.timeout_ms` asked on every call so an
   * admin's change applies without a restart (P-0993); `DEFAULT_STORAGE_TIMEOUT_MS` when absent.
   */
  timeoutMs?: number | (() => Promise<number>);
  /**
   * The timeout of `digest`, or a reader of `vendors.r2.digest_timeout_ms` asked on every digest
   * (P-1005, TRX-781); `DEFAULT_DIGEST_TIMEOUT_MS` when absent.
   */
  digestTimeoutMs?: number | (() => Promise<number>);
  /** Injected for tests. */
  now?: () => Date;
  fetch?: typeof fetch;
}

/** R2 signs with region `auto`. */
const R2_REGION = 'auto';
const PROVIDER = 'r2';

/** The storage port on R2 through the S3 API (path-style URLs, SigV4). */
export const createR2Storage = (config: R2StorageConfig): ObjectStorage => {
  const endpoint = trimTrailingSlashes(config.endpoint);
  const credentials: SigningCredentials = {
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    region: R2_REGION,
  };
  const now = config.now ?? (() => new Date());
  const doFetch = config.fetch ?? fetch;
  const timeoutOf = async (): Promise<number> =>
    typeof config.timeoutMs === 'function'
      ? config.timeoutMs()
      : (config.timeoutMs ?? DEFAULT_STORAGE_TIMEOUT_MS);
  const digestTimeoutOf = async (): Promise<number> =>
    typeof config.digestTimeoutMs === 'function'
      ? config.digestTimeoutMs()
      : (config.digestTimeoutMs ?? DEFAULT_DIGEST_TIMEOUT_MS);
  const bucketName = (bucket: Bucket) => config.buckets[bucket];

  const call = (
    method: 'HEAD' | 'PUT' | 'DELETE',
    ref: ObjectRef,
    headers?: Record<string, string>,
  ) => {
    assertObjectKey(ref.key);
    const url = new URL(objectPath(bucketName(ref.bucket), ref.key), `${endpoint}/`);
    // The key is checked before anything is awaited, so a bad key still throws at once.
    return timeoutOf().then((timeoutMs) =>
      withOutboundTimeout({ provider: PROVIDER, timeoutMs }, async (signal) => {
        const signed = signRequest(credentials, { method, url, headers, now: now() });
        const res = await doFetch(url, { method, headers: signed, signal });
        // Read the body inside the timeout; HEAD has none.
        const body = method === 'HEAD' ? '' : await res.text();
        return { res, body };
      }),
    );
  };

  const failed = (operation: string, status: number) =>
    new ProblemError('provider_error', { detail: `${PROVIDER} ${operation} answered ${status}` });

  return {
    presignUpload: (declaration, options = {}) => {
      assertUploadDeclaration(declaration);
      const expiresInSeconds = options.expiresInSeconds ?? DEFAULT_UPLOAD_URL_SECONDS;
      assertExpiry(expiresInSeconds, SIGV4_MAX_EXPIRES_SECONDS);
      const issuedAt = now();
      const url = presignUrl(credentials, {
        method: 'PUT',
        endpoint,
        bucket: bucketName('quarantine'),
        key: declaration.key,
        expiresInSeconds,
        now: issuedAt,
        signedHeaders: {
          'content-type': declaration.contentType,
          'content-length': String(declaration.bytes),
        },
        // P-1053 (TRX-829): create-only, so a completed upload cannot be replaced through the URL
        // while it lives (412 once the object exists). Every upload surface signs here.
        createOnly: true,
      });
      return {
        method: 'PUT',
        url,
        headers: {
          'Content-Type': declaration.contentType,
          [CREATE_ONLY_HEADER.name]: CREATE_ONLY_HEADER.value,
        },
        bytes: declaration.bytes,
        expiresAt: new Date(issuedAt.getTime() + expiresInSeconds * 1000),
      };
    },

    presignDownload: (ref, options = {}) => {
      assertObjectKey(ref.key);
      const expiresInSeconds = options.expiresInSeconds ?? DEFAULT_DOWNLOAD_URL_SECONDS;
      assertExpiry(expiresInSeconds, SIGV4_MAX_EXPIRES_SECONDS);
      const issuedAt = now();
      const url = presignUrl(credentials, {
        method: 'GET',
        endpoint,
        bucket: bucketName(ref.bucket),
        key: ref.key,
        expiresInSeconds,
        now: issuedAt,
        ...(options.responseContentType || options.responseContentDisposition
          ? {
              signedQuery: {
                ...(options.responseContentType
                  ? { 'response-content-type': options.responseContentType }
                  : {}),
                ...(options.responseContentDisposition
                  ? { 'response-content-disposition': options.responseContentDisposition }
                  : {}),
              },
            }
          : {}),
      });
      return { url, expiresAt: new Date(issuedAt.getTime() + expiresInSeconds * 1000) };
    },

    head: async (ref) => {
      const { res } = await call('HEAD', ref);
      if (res.status === 404) return null;
      if (!res.ok) throw failed('head', res.status);
      // `Number(null)` is 0: a missing header must not read as an empty object.
      const length = res.headers.get('content-length') ?? '';
      const bytes = Number(length);
      if (!/^\d+$/.test(length) || !Number.isSafeInteger(bytes)) throw failed('head', res.status);
      return {
        bytes,
        contentType: res.headers.get('content-type') ?? '',
        etag: res.headers.get('etag') ?? '',
      };
    },

    digest: async (ref, options) => {
      assertObjectKey(ref.key);
      const url = new URL(objectPath(bucketName(ref.bucket), ref.key), `${endpoint}/`);
      const timeout = {
        provider: PROVIDER,
        timeoutMs: await digestTimeoutOf(),
      };
      return withOutboundTimeout(timeout, async (signal): Promise<ObjectDigest> => {
        const signed = signRequest(credentials, { method: 'GET', url, now: now() });
        const res = await doFetch(url, { method: 'GET', headers: signed, signal });
        if (res.status === 404) {
          await res.body?.cancel();
          return { outcome: 'missing' };
        }
        if (!res.ok || !res.body) {
          await res.body?.cancel();
          throw failed('get', res.status);
        }
        const declared = Number(res.headers.get('content-length') ?? '');
        if (Number.isFinite(declared) && declared > options.maxBytes) {
          await res.body.cancel();
          return { outcome: 'too_large' };
        }
        // Chunk by chunk: the object is never held whole, and reading stops past the ceiling.
        const hash = createHash('sha256');
        const head = new Uint8Array(DIGEST_HEAD_BYTES);
        let bytes = 0;
        const reader = (res.body as ReadableStream<Uint8Array>).getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (bytes < DIGEST_HEAD_BYTES) {
            head.set(value.subarray(0, DIGEST_HEAD_BYTES - bytes), bytes);
          }
          bytes += value.byteLength;
          if (bytes > options.maxBytes) {
            await reader.cancel();
            return { outcome: 'too_large' };
          }
          hash.update(value);
        }
        return {
          outcome: 'hashed',
          sha256: hash.digest('hex'),
          bytes,
          head: head.slice(0, Math.min(bytes, DIGEST_HEAD_BYTES)),
        };
      });
    },

    copy: async (from, to) => {
      assertObjectKey(from.key);
      const { res, body } = await call('PUT', to, {
        'x-amz-copy-source': objectPath(bucketName(from.bucket), from.key),
      });
      if (res.status === 404) {
        throw new ProblemError('not_found', { detail: 'copy source not found' });
      }
      // The S3 API can answer a copy with 200 and an error document.
      if (!res.ok || body.includes('<Error>')) throw failed('copy', res.status);
    },

    delete: async (ref) => {
      const { res } = await call('DELETE', ref);
      if (!res.ok && res.status !== 404) throw failed('delete', res.status);
    },
  };
};

/** The settings `createR2Storage` needs, from the validated environment. */
export interface R2Env {
  R2_ACCOUNT_ID: string;
  R2_ENDPOINT: string;
  R2_ACCESS_KEY_ID: string;
  R2_SECRET_ACCESS_KEY: string;
  R2_BUCKET_QUARANTINE: string;
  R2_BUCKET_ORIGINALS: string;
  R2_BUCKET_VARIANTS: string;
  R2_BUCKET_EXPORTS: string;
  R2_BUCKET_BACKUPS: string;
}

/**
 * Builds the R2 configuration, or throws naming every missing setting (never a value). The
 * endpoint is `R2_ENDPOINT` when set, else the account endpoint from `R2_ACCOUNT_ID`.
 */
export const r2ConfigFromEnv = (env: R2Env): R2StorageConfig => {
  const missing: string[] = [];
  if (!env.R2_ENDPOINT && !env.R2_ACCOUNT_ID) missing.push('R2_ACCOUNT_ID');
  if (!env.R2_ACCESS_KEY_ID) missing.push('R2_ACCESS_KEY_ID');
  if (!env.R2_SECRET_ACCESS_KEY) missing.push('R2_SECRET_ACCESS_KEY');
  if (missing.length > 0) {
    throw new Error(`storage is not configured: set ${missing.join(', ')} (see .env.example)`);
  }
  return {
    endpoint: env.R2_ENDPOINT || `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    buckets: {
      quarantine: env.R2_BUCKET_QUARANTINE,
      originals: env.R2_BUCKET_ORIGINALS,
      variants: env.R2_BUCKET_VARIANTS,
      exports: env.R2_BUCKET_EXPORTS,
      backups: env.R2_BUCKET_BACKUPS,
    },
  };
};
