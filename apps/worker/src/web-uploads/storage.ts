import { createHash } from 'node:crypto';
import { deleteObject, getObjectBytes, putObject, type ObjectTarget } from '@1minitman/storage';
import { bucketName } from '../config/buckets';
import { loadEnv, type WorkerEnv } from '../config/env';
import type { Logger } from '../platform/logger';

// Where website uploads live (MOD-14-WRK-01, P-0567; TRX-352): the API's presigned PUT writes them
// to the quarantine bucket under `web/<purpose>/<uuid>` (MOD-14-API-06), and they stay there. The
// worker's jobs read, rewrite (a JPEG without its metadata) and delete them through this port, so a
// test hands in an in-memory store and never reaches R2.

type Options = { signal?: AbortSignal };

export interface WebUploadObjectStore {
  /** The object's bytes, or null when there is none. */
  get(key: string, options?: Options): Promise<Uint8Array | null>;
  /** Writes the object whole, replacing it. */
  put(key: string, bytes: Uint8Array, contentType: string, options?: Options): Promise<void>;
  /** Deletes the object; one that is not there counts as deleted. */
  delete(key: string, options?: Options): Promise<void>;
}

export type WebUploadStorage =
  { ok: true; store: WebUploadObjectStore } | { ok: false; missing: string[] };

type StorageEnv = Partial<
  Pick<
    WorkerEnv,
    | 'APP_ENV'
    | 'R2_ACCOUNT_ID'
    | 'R2_ENDPOINT'
    | 'R2_ACCESS_KEY_ID'
    | 'R2_SECRET_ACCESS_KEY'
    | 'R2_BUCKET_QUARANTINE'
  >
>;

/**
 * The quarantine bucket from the validated environment, or the names (never values) missing. The
 * bucket name falls back to its `.env.example` name on a local machine only (P-0532).
 */
export const webUploadStorageFromEnv = (
  env: StorageEnv,
  overrides: Pick<ObjectTarget, 'fetch' | 'now'> = {},
): WebUploadStorage => {
  const bucket = bucketName(env.APP_ENV, env.R2_BUCKET_QUARANTINE, 'media-quarantine');
  const required = {
    R2_ACCOUNT_ID: env.R2_ENDPOINT ? 'set' : env.R2_ACCOUNT_ID,
    R2_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY,
    R2_BUCKET_QUARANTINE: bucket,
  };
  const missing = Object.entries(required)
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length > 0) return { ok: false, missing };
  const target: ObjectTarget = {
    endpoint: env.R2_ENDPOINT ?? `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    // R2 signs with region `auto`.
    credentials: {
      accessKeyId: env.R2_ACCESS_KEY_ID!,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY!,
      region: 'auto',
    },
    bucket: bucket!,
    ...overrides,
  };
  return {
    ok: true,
    store: {
      get: (key, options = {}) => getObjectBytes(target, key, options),
      put: async (key, bytes, contentType, options = {}) => {
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        await putObject(target, key, { file: new Blob([bytes]), sha256, contentType }, options);
      },
      delete: (key, options = {}) => deleteObject(target, key, options),
    },
  };
};

/** The same from the process environment, read when a job runs. */
export const webUploadStorageFromProcess = (
  source: Record<string, string | undefined> = process.env,
): WebUploadStorage => webUploadStorageFromEnv(loadEnv(source));

/**
 * The store a job runs with, or null when it should skip: without storage settings a job is
 * skipped in `local` (warned) and fails elsewhere, naming the settings, as `intro.audio.purge` does.
 */
export const openWebUploadStore = (
  job: string,
  storage: WebUploadStorage,
  appEnv: string,
  logger: Logger,
): WebUploadObjectStore | null => {
  if (storage.ok) return storage.store;
  if (appEnv === 'local') {
    logger.warn(`${job} skipped: not configured`, { missing: storage.missing });
    return null;
  }
  throw new Error(`${job} is not configured: set ${storage.missing.join(', ')}`);
};

/**
 * A `uuid[]` literal (`{a,b}`) for a list of ids, bound as text and cast in SQL: postgres.js
 * array parameters fail on a fresh connection's first query. Null stays null (no scope).
 */
export const uuidList = (ids: readonly string[] | null | undefined): string | null =>
  ids ? `{${ids.join(',')}}` : null;
