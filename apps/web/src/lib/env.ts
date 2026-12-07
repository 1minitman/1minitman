import { z } from 'zod';

/** An unset setting reaches the bundle as an empty string (`VITE_SENTRY_DSN=` in .env.example). */
const emptyAsAbsent = (value: unknown) => (value === '' ? undefined : value);

/**
 * Build-time settings, validated when the app boots. Only VITE_ names reach the browser,
 * and everything in the bundle is public: never add a secret here.
 *
 * Every setting has a safe default, so the app builds and runs with no env file at all (CI,
 * a fresh clone): the API on its local port, error reporting off.
 */
const EnvSchema = z.object({
  VITE_API_URL: z.preprocess(emptyAsAbsent, z.url().default('http://localhost:4000')),
  /** Empty or absent turns error reporting off; it is never an error. */
  VITE_SENTRY_DSN: z.preprocess(emptyAsAbsent, z.url().optional()),
  /** Where this build runs; names the environment on an error report (GAP-MOD00-46). */
  VITE_APP_ENV: z.preprocess(
    emptyAsAbsent,
    z.enum(['local', 'staging', 'production']).default('local'),
  ),
  /** The commit this build was made from, set by the deploy workflow; names the release. */
  VITE_RELEASE: z.preprocess(emptyAsAbsent, z.string().max(64).optional()),
});

export interface Env {
  readonly apiUrl: string;
  readonly sentryDsn: string | undefined;
  readonly appEnv: 'local' | 'staging' | 'production';
  readonly release: string | undefined;
}

export const parseEnv = (raw: unknown): Env => {
  const parsed = EnvSchema.safeParse(raw);
  if (!parsed.success) {
    const names = parsed.error.issues.map((issue) => issue.path.join('.')).join(', ');
    throw new Error(`Invalid settings: ${names}. See .env.example.`);
  }
  return {
    apiUrl: parsed.data.VITE_API_URL,
    sentryDsn: parsed.data.VITE_SENTRY_DSN,
    appEnv: parsed.data.VITE_APP_ENV,
    release: parsed.data.VITE_RELEASE,
  };
};

export const env = parseEnv(import.meta.env);
