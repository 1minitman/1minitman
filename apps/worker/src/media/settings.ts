import type { ObjectTarget } from '@1minitman/storage';
import { bucketName } from '../config/buckets';
import { loadEnv, type WorkerEnv } from '../config/env';

// Where media is read and written (MOD-04-WRK-01, shared with WRK-02's purge; [TR §4.3]): uploads
// in `media-quarantine`, processed renditions in `media-variants`, and `media-originals`. Private buckets; the API signs short-lived reads.

export interface MediaTargets {
  quarantine: ObjectTarget;
  originals: ObjectTarget;
  variants: ObjectTarget;
}

export type MediaStorage = { ok: true; targets: MediaTargets } | { ok: false; missing: string[] };

type MediaEnv = Partial<
  Pick<
    WorkerEnv,
    | 'APP_ENV'
    | 'R2_ACCOUNT_ID'
    | 'R2_ENDPOINT'
    | 'R2_ACCESS_KEY_ID'
    | 'R2_SECRET_ACCESS_KEY'
    | 'R2_BUCKET_QUARANTINE'
    | 'R2_BUCKET_ORIGINALS'
    | 'R2_BUCKET_VARIANTS'
  >
>;

/**
 * The three media buckets from the validated environment, or the names (never values) missing.
 * A bucket name falls back to its `.env.example` name on a local machine only (P-0532).
 */
export const mediaStorageFromEnv = (env: MediaEnv): MediaStorage => {
  const buckets = {
    quarantine: bucketName(env.APP_ENV, env.R2_BUCKET_QUARANTINE, 'media-quarantine'),
    originals: bucketName(env.APP_ENV, env.R2_BUCKET_ORIGINALS, 'media-originals'),
    variants: bucketName(env.APP_ENV, env.R2_BUCKET_VARIANTS, 'media-variants'),
  };
  const required = {
    R2_ACCOUNT_ID: env.R2_ENDPOINT ? 'set' : env.R2_ACCOUNT_ID,
    R2_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY,
    R2_BUCKET_QUARANTINE: buckets.quarantine,
    R2_BUCKET_ORIGINALS: buckets.originals,
    R2_BUCKET_VARIANTS: buckets.variants,
  };
  const missing = Object.entries(required)
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length > 0) return { ok: false, missing };
  const target = (bucket: string): ObjectTarget => ({
    endpoint: env.R2_ENDPOINT ?? `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    // R2 signs with region `auto`.
    credentials: {
      accessKeyId: env.R2_ACCESS_KEY_ID!,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY!,
      region: 'auto',
    },
    bucket,
  });
  return {
    ok: true,
    targets: {
      quarantine: target(buckets.quarantine!),
      originals: target(buckets.originals!),
      variants: target(buckets.variants!),
    },
  };
};

/** The same from the process environment, read when a job runs. */
export const mediaStorageFromProcess = (
  source: Record<string, string | undefined> = process.env,
): MediaStorage => mediaStorageFromEnv(loadEnv(source));
