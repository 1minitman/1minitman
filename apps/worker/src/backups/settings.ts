import type { ObjectTarget } from '@1minitman/storage';
import { loadEnv, type WorkerEnv } from '../config/env';
import { createKmsDataKeys, type DataKeys } from './data-keys';

/** Everything `backups.dump` needs at run time. */
export interface BackupRuntime {
  databaseUrl: string;
  pgDump: string;
  target: ObjectTarget;
  dataKeys: DataKeys;
}

export type BackupSettings =
  { ok: true; runtime: BackupRuntime } | { ok: false; missing: string[] };

type BackupEnv = Partial<
  Pick<
    WorkerEnv,
    | 'BACKUP_DATABASE_URL'
    | 'PG_DUMP_PATH'
    | 'R2_ACCOUNT_ID'
    | 'R2_ENDPOINT'
    | 'R2_BUCKET_BACKUPS'
    | 'R2_BACKUPS_ACCESS_KEY_ID'
    | 'R2_BACKUPS_SECRET_ACCESS_KEY'
    | 'AWS_REGION'
    | 'AWS_ACCESS_KEY_ID'
    | 'AWS_SECRET_ACCESS_KEY'
    | 'AWS_KMS_KEY_ID'
  >
>;

/** R2 signs with region `auto`. */
const R2_REGION = 'auto';

/**
 * The backup runtime from the validated environment, or the names (never the values) of the
 * settings that are missing. The bucket name defaults to `backups` ([TR §4.3], `.env.example`).
 */
export const backupSettingsFromEnv = (env: BackupEnv): BackupSettings => {
  const required = {
    BACKUP_DATABASE_URL: env.BACKUP_DATABASE_URL,
    R2_ACCOUNT_ID: env.R2_ENDPOINT ? 'set' : env.R2_ACCOUNT_ID,
    R2_BACKUPS_ACCESS_KEY_ID: env.R2_BACKUPS_ACCESS_KEY_ID,
    R2_BACKUPS_SECRET_ACCESS_KEY: env.R2_BACKUPS_SECRET_ACCESS_KEY,
    AWS_REGION: env.AWS_REGION,
    AWS_ACCESS_KEY_ID: env.AWS_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: env.AWS_SECRET_ACCESS_KEY,
    AWS_KMS_KEY_ID: env.AWS_KMS_KEY_ID,
  };
  const missing = Object.entries(required)
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length > 0) return { ok: false, missing };
  return {
    ok: true,
    runtime: {
      databaseUrl: env.BACKUP_DATABASE_URL!,
      pgDump: env.PG_DUMP_PATH ?? 'pg_dump',
      target: {
        endpoint: env.R2_ENDPOINT ?? `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
        credentials: {
          accessKeyId: env.R2_BACKUPS_ACCESS_KEY_ID!,
          secretAccessKey: env.R2_BACKUPS_SECRET_ACCESS_KEY!,
          region: R2_REGION,
        },
        bucket: env.R2_BUCKET_BACKUPS ?? 'backups',
      },
      dataKeys: createKmsDataKeys({
        region: env.AWS_REGION!,
        accessKeyId: env.AWS_ACCESS_KEY_ID!,
        secretAccessKey: env.AWS_SECRET_ACCESS_KEY!,
        keyId: env.AWS_KMS_KEY_ID!,
      }),
    },
  };
};

/** The same from the process environment, validated as `main.ts` validates it at start. */
export const backupSettingsFromProcess = (
  source: Record<string, string | undefined> = process.env,
): BackupSettings => backupSettingsFromEnv(loadEnv(source));
