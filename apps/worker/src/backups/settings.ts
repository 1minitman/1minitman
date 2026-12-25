import type { ObjectTarget } from '@1minitman/storage';
import { bucketName } from '../config/buckets';
import { loadEnv, type WorkerEnv } from '../config/env';
import {
  createKeyPairDataKeys,
  createKmsDataKeys,
  type DataKeys,
  KeyPairError,
  type KeyMode,
} from './data-keys';

/** Everything `backups.dump` needs at run time. */
export interface BackupRuntime {
  databaseUrl: string;
  pgDump: string;
  target: ObjectTarget;
  dataKeys: DataKeys;
}

/**
 * `missing` names settings to supply; `refused` says why the settings given are not acceptable
 * (production with the key pair, or a key that does not parse). Neither ever carries a value.
 */
export type BackupSettings =
  | { ok: true; runtime: BackupRuntime }
  | { ok: false; missing: string[] }
  | { ok: false; refused: string };

type BackupEnv = Partial<
  Pick<
    WorkerEnv,
    | 'APP_ENV'
    | 'BACKUP_ENCRYPTION'
    | 'BACKUP_PUBLIC_KEY'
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
 * The key mode for an environment (owner decision 29 Nov 2026, 1MM-ADR-0082): `kms` is required
 * in production and is its default; elsewhere the free key pair is the default.
 */
export const backupKeyMode = (
  appEnv: string | undefined,
  requested: KeyMode | undefined,
): { ok: true; mode: KeyMode } | { ok: false; refused: string } => {
  if (appEnv !== 'production') return { ok: true, mode: requested ?? 'keypair' };
  if (requested && requested !== 'kms') {
    return {
      ok: false,
      refused:
        'BACKUP_ENCRYPTION must be kms in production: production backups use a KMS data key (TRX-011)',
    };
  }
  return { ok: true, mode: 'kms' };
};

/**
 * The backup runtime from the validated environment, or the names (never the values) of the
 * settings that are missing. The bucket name falls back to `backups` ([TR §4.3], `.env.example`) on a
 * local machine only (P-0532).
 * The AWS settings are asked for in `kms` mode only; `keypair` mode needs `BACKUP_PUBLIC_KEY`.
 */
export const backupSettingsFromEnv = (
  env: BackupEnv,
  /** `vendors.aws.timeout_ms`, read by the job when the run starts (P-1005, TRX-781). */
  options: { kmsTimeoutMs?: number } = {},
): BackupSettings => {
  const keyMode = backupKeyMode(env.APP_ENV, env.BACKUP_ENCRYPTION);
  if (!keyMode.ok) return keyMode;
  const { mode } = keyMode;
  const bucket = bucketName(env.APP_ENV, env.R2_BUCKET_BACKUPS, 'backups');
  const required = {
    BACKUP_DATABASE_URL: env.BACKUP_DATABASE_URL,
    R2_BUCKET_BACKUPS: bucket,
    R2_ACCOUNT_ID: env.R2_ENDPOINT ? 'set' : env.R2_ACCOUNT_ID,
    R2_BACKUPS_ACCESS_KEY_ID: env.R2_BACKUPS_ACCESS_KEY_ID,
    R2_BACKUPS_SECRET_ACCESS_KEY: env.R2_BACKUPS_SECRET_ACCESS_KEY,
    ...(mode === 'kms'
      ? {
          AWS_REGION: env.AWS_REGION,
          AWS_ACCESS_KEY_ID: env.AWS_ACCESS_KEY_ID,
          AWS_SECRET_ACCESS_KEY: env.AWS_SECRET_ACCESS_KEY,
          AWS_KMS_KEY_ID: env.AWS_KMS_KEY_ID,
        }
      : { BACKUP_PUBLIC_KEY: env.BACKUP_PUBLIC_KEY }),
  };
  const missing = Object.entries(required)
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length > 0) return { ok: false, missing };
  let dataKeys: DataKeys;
  try {
    // The worker is given the public key only: it can seal a dump, never open one.
    dataKeys =
      mode === 'kms'
        ? createKmsDataKeys({
            region: env.AWS_REGION!,
            accessKeyId: env.AWS_ACCESS_KEY_ID!,
            secretAccessKey: env.AWS_SECRET_ACCESS_KEY!,
            keyId: env.AWS_KMS_KEY_ID!,
            ...(options.kmsTimeoutMs === undefined ? {} : { timeoutMs: options.kmsTimeoutMs }),
          })
        : createKeyPairDataKeys({ publicKey: env.BACKUP_PUBLIC_KEY! });
  } catch (error) {
    if (error instanceof KeyPairError) return { ok: false, refused: error.message };
    throw error;
  }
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
        bucket: bucket!,
      },
      dataKeys,
    },
  };
};

/** The same from the process environment, validated as `main.ts` validates it at start. */
export const backupSettingsFromProcess = (
  source: Record<string, string | undefined> = process.env,
  options: { kmsTimeoutMs?: number } = {},
): BackupSettings => backupSettingsFromEnv(loadEnv(source), options);

/**
 * The job's settings reader (`createBackupsDump`): this process's environment with the run's KMS
 * timeout (`vendors.aws.timeout_ms`, P-1005).
 */
export const backupSettingsForRun = (timeouts: { kmsTimeoutMs: number }): BackupSettings =>
  backupSettingsFromProcess(process.env, timeouts);
