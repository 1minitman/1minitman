/**
 * P-1162 (TRX-936): what every hosted worker needs to start (`REQUIRED_OUTSIDE_LOCAL` and the key
 * sources in `env.ts`), for tests that load the environment as staging or production. Synthetic,
 * obviously fake values only; never a real credential.
 */
export const HOSTED_WORKER_SETTINGS = {
  RESEND_API_KEY: 're_synthetic',
  EMAIL_FROM: '1minitman <no-reply@example.test>',
  ADMIN_CONSOLE_ORIGIN: 'https://admin.example.test',
  PUBLIC_SITE_URL: 'https://www.example.test',
  PUBLIC_API_URL: 'https://api.example.test',
  REDIS_URL: 'rediss://default:synthetic@redis.example.test:6379',
  R2_ACCOUNT_ID: 'test-account',
  R2_ACCESS_KEY_ID: 'test-r2-access-key-id',
  R2_SECRET_ACCESS_KEY: 'test-r2-secret-access-key',
  R2_BUCKET_QUARANTINE: 'staging-media-quarantine',
  R2_BUCKET_ORIGINALS: 'staging-media-originals',
  R2_BUCKET_VARIANTS: 'staging-media-variants',
  R2_BUCKET_EXPORTS: 'staging-exports',
  R2_BUCKET_INVOICES: 'staging-invoice-documents',
  BACKUP_DATABASE_URL: 'postgres://backup@localhost:5432/db',
  R2_BUCKET_BACKUPS: 'staging-backups',
  R2_BACKUPS_ACCESS_KEY_ID: 'test-r2-backups-access-key-id',
  R2_BACKUPS_SECRET_ACCESS_KEY: 'test-r2-backups-secret-access-key',
  TRIAL_IDENTITY_KEY: 't'.repeat(64),
} as const;

/** The KMS settings that stand in for the local master key before production. */
export const HOSTED_KMS_SETTINGS = {
  AWS_REGION: 'eu-west-1',
  AWS_KMS_KEY_ID: 'test-kms-key-id',
  AWS_ACCESS_KEY_ID: 'test-aws-access-key-id',
  AWS_SECRET_ACCESS_KEY: 'test-aws-secret-access-key',
} as const;

/** A synthetic local master key (32 bytes in base64). */
export const HOSTED_FIELD_KEY = Buffer.from(new Uint8Array(32).fill(7)).toString('base64');

/**
 * Every setting a worker in `appEnv` must have, beyond APP_ENV and the two database URLs: kms dumps
 * and a signed erasure log in production (its KMS requirement is #559's, P-0569); before it the
 * local master key and a backup public key.
 */
export const hostedWorkerSettings = (appEnv: string): Record<string, string> => ({
  ...HOSTED_WORKER_SETTINGS,
  ...(appEnv === 'production'
    ? { BACKUP_ENCRYPTION: 'kms', ERASURE_LOG_HMAC_KEY: 'k'.repeat(32) }
    : { FIELD_ENCRYPTION_KEY: HOSTED_FIELD_KEY, BACKUP_PUBLIC_KEY: 'test-backup-public-key' }),
});
