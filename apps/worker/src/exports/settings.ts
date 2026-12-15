import type { ObjectTarget } from '@1minitman/storage';
import { bucketName } from '../config/buckets';
import { loadEnv, type WorkerEnv } from '../config/env';

// Where console exports are written (MOD-01-WRK-02, TRX-118): the `exports` bucket ([TR §4.3]),
// encrypted at rest by the store itself, so a signed link hands the admin a readable file.

export type ExportStorage = { ok: true; target: ObjectTarget } | { ok: false; missing: string[] };

type ExportEnv = Partial<
  Pick<
    WorkerEnv,
    | 'APP_ENV'
    | 'R2_ACCOUNT_ID'
    | 'R2_ENDPOINT'
    | 'R2_ACCESS_KEY_ID'
    | 'R2_SECRET_ACCESS_KEY'
    | 'R2_BUCKET_EXPORTS'
  >
>;

/** The exports bucket from the validated environment, or the names (never values) missing. */
export const exportStorageFromEnv = (env: ExportEnv): ExportStorage => {
  const bucket = bucketName(env.APP_ENV, env.R2_BUCKET_EXPORTS, 'exports');
  const required = {
    R2_ACCOUNT_ID: env.R2_ENDPOINT ? 'set' : env.R2_ACCOUNT_ID,
    R2_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY,
    R2_BUCKET_EXPORTS: bucket,
  };
  const missing = Object.entries(required)
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length > 0) return { ok: false, missing };
  return {
    ok: true,
    target: {
      endpoint: env.R2_ENDPOINT ?? `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      // R2 signs with region `auto`.
      credentials: {
        accessKeyId: env.R2_ACCESS_KEY_ID!,
        secretAccessKey: env.R2_SECRET_ACCESS_KEY!,
        region: 'auto',
      },
      bucket: bucket!,
    },
  };
};

/** The same from the process environment, read when a job runs. */
export const exportStorageFromProcess = (
  source: Record<string, string | undefined> = process.env,
): ExportStorage => exportStorageFromEnv(loadEnv(source));
