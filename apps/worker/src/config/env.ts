import { EnvironmentSchema } from '@1minitman/contracts';
import { z } from 'zod';

/** An optional setting: blank means unset. */
const optional = z
  .string()
  .optional()
  .transform((value) => (value?.trim() ? value.trim() : undefined));

const EnvSchema = z.object({
  APP_ENV: EnvironmentSchema.default('local'),
  APP_VERSION: z.string().default('0.1.0'),
  /** Business data, as the app_worker role (no schema changes). */
  WORKER_DATABASE_URL: z.url(),
  /** pg-boss queue, as the app_queue role: owns the pgboss schema and nothing else. Direct connection. */
  QUEUE_DATABASE_URL: z.url(),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  /** Sentry project of the worker. Empty turns error reporting off (local development). */
  SENTRY_DSN_WORKER: z
    .string()
    .optional()
    .transform((value) => (value?.trim() ? value.trim() : undefined))
    .pipe(z.url().optional()),
  // ---- backups.dump (MOD-00-WRK-02). All optional here: the job names what is missing when it
  // runs, and outside `local` a missing setting fails the job (src/backups/settings.ts).
  /** The read-only dump login (`app_backup`, BYPASSRLS), never the migration login. */
  BACKUP_DATABASE_URL: optional,
  /** `pg_dump` of the server's major version; found on PATH unless set. */
  PG_DUMP_PATH: optional,
  R2_ACCOUNT_ID: optional,
  R2_ENDPOINT: optional,
  R2_BUCKET_BACKUPS: optional,
  /** Credentials for the `backups` bucket only, apart from the media ones (1MM-DB-05 13.1). */
  R2_BACKUPS_ACCESS_KEY_ID: optional,
  R2_BACKUPS_SECRET_ACCESS_KEY: optional,
  AWS_REGION: optional,
  AWS_ACCESS_KEY_ID: optional,
  AWS_SECRET_ACCESS_KEY: optional,
  /** The KMS key that wraps each dump's data key (TRX-011). */
  AWS_KMS_KEY_ID: optional,
});

export type WorkerEnv = z.infer<typeof EnvSchema>;

export const loadEnv = (source: Record<string, string | undefined> = process.env) => {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(
      `Invalid environment. Check .env.development against .env.example:\n${lines.join('\n')}`,
    );
  }
  return parsed.data;
};
