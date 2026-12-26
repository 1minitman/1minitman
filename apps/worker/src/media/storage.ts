import { deleteObject, type ObjectTarget } from '@1minitman/storage';
import { loadEnv, type WorkerEnv } from '../config/env';

// The worker's media storage port (MOD-08-WRK-02, TRX-269): deletes media objects in the media
// buckets ([TR §4.3]) with the media token. `intro.audio.purge` is its first user; a voice note
// is in `quarantine` until `media.process` (MOD-04-WRK-01) writes its renditions to `variants`.
// P-1054 (TRX-830, M3): `variants` is reachable too, so a purged voice note's renditions go.

export type MediaBucket = 'quarantine' | 'originals' | 'variants';
/** The buckets an asset's storage key is deleted from; renditions have keys of their own. */
export const MEDIA_BUCKETS: readonly MediaBucket[] = ['quarantine', 'originals'];

export interface MediaObjectStore {
  /** Deletes the object; one that is not there counts as deleted. */
  delete(bucket: MediaBucket, key: string, options?: { signal?: AbortSignal }): Promise<void>;
}

export type MediaStorage = { ok: true; store: MediaObjectStore } | { ok: false; missing: string[] };

type MediaEnv = Partial<
  Pick<
    WorkerEnv,
    | 'R2_ACCOUNT_ID'
    | 'R2_ENDPOINT'
    | 'R2_ACCESS_KEY_ID'
    | 'R2_SECRET_ACCESS_KEY'
    | 'R2_BUCKET_QUARANTINE'
    | 'R2_BUCKET_ORIGINALS'
    | 'R2_BUCKET_VARIANTS'
  >
>;

/** The port over R2 from the validated environment, or the names (never values) missing. */
export const mediaStorageFromEnv = (
  env: MediaEnv,
  overrides: Pick<ObjectTarget, 'fetch' | 'now'> = {},
): MediaStorage => {
  const required = {
    R2_ACCOUNT_ID: env.R2_ENDPOINT ? 'set' : env.R2_ACCOUNT_ID,
    R2_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY,
    R2_BUCKET_QUARANTINE: env.R2_BUCKET_QUARANTINE,
    R2_BUCKET_ORIGINALS: env.R2_BUCKET_ORIGINALS,
    R2_BUCKET_VARIANTS: env.R2_BUCKET_VARIANTS,
  };
  const missing = Object.entries(required)
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length > 0) return { ok: false, missing };
  const buckets: Record<MediaBucket, string> = {
    quarantine: env.R2_BUCKET_QUARANTINE!,
    originals: env.R2_BUCKET_ORIGINALS!,
    variants: env.R2_BUCKET_VARIANTS!,
  };
  const target = (bucket: MediaBucket): ObjectTarget => ({
    endpoint: env.R2_ENDPOINT ?? `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    // R2 signs with region `auto`.
    credentials: {
      accessKeyId: env.R2_ACCESS_KEY_ID!,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY!,
      region: 'auto',
    },
    bucket: buckets[bucket],
    ...overrides,
  });
  return {
    ok: true,
    store: {
      delete: (bucket, key, options = {}) => deleteObject(target(bucket), key, options),
    },
  };
};

/** The same from the process environment, read when a job runs. */
export const mediaStorageFromProcess = (
  source: Record<string, string | undefined> = process.env,
): MediaStorage => mediaStorageFromEnv(loadEnv(source));
