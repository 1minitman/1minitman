import { z } from 'zod';

/** An unset setting reaches the bundle as an empty string (`VITE_SENTRY_DSN=` in .env.example). */
const emptyAsAbsent = (value: unknown) => (value === '' ? undefined : value);

/**
 * Build-time settings, validated when the app boots. Only VITE_ names reach the browser,
 * and everything in the bundle is public: never add a secret here.
 *
 * Every setting has a safe default, so the app builds and runs with no env file at all (CI,
 * a fresh clone): the API on its local port, error reporting off. The local default stops at
 * `VITE_APP_ENV`: staging and production must name their API, over https.
 */
const LOCAL_API_URL = 'http://localhost:4000';
const webUrl = () => z.url({ protocol: /^https?$/ });

const EnvSchema = z.object({
  VITE_API_URL: z.preprocess(emptyAsAbsent, webUrl().optional()),
  /** Empty or absent turns error reporting off; it is never an error. */
  VITE_SENTRY_DSN: z.preprocess(emptyAsAbsent, webUrl().optional()),
  /** Where this build runs; names the environment on an error report (GAP-MOD00-46). */
  VITE_APP_ENV: z.preprocess(
    emptyAsAbsent,
    z.enum(['local', 'staging', 'production']).default('local'),
  ),
  /** The commit this build was made from, set by the deploy workflow; names the release. */
  VITE_RELEASE: z.preprocess(emptyAsAbsent, z.string().max(64).optional()),
  /**
   * The website's address, shared with the website (`.env.example`). Sign-in links "Create an
   * account" to its download page (coordinator Q2: no sign-up on the web); without it the link
   * is not shown.
   */
  PUBLIC_SITE_URL: z.preprocess(emptyAsAbsent, webUrl().optional()),
});

export interface Env {
  readonly apiUrl: string;
  readonly sentryDsn: string | undefined;
  readonly appEnv: 'local' | 'staging' | 'production';
  readonly release: string | undefined;
  readonly siteUrl: string | undefined;
}

export const parseEnv = (raw: unknown): Env => {
  const parsed = EnvSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    const names = parsed.error.issues.map((issue) => issue.path.join('.')).join(', ');
    throw new Error(`Invalid settings: ${names}. See .env.example.`);
  }
  const { VITE_API_URL: apiUrl, VITE_APP_ENV: appEnv } = parsed.data;
  // A hosted build never falls back to the local API, and never calls it in the clear.
  if (appEnv !== 'local' && !apiUrl?.startsWith('https://')) {
    throw new Error(
      `Invalid settings: VITE_API_URL must be an https address when VITE_APP_ENV is ${appEnv}. See .env.example.`,
    );
  }
  return {
    apiUrl: apiUrl ?? LOCAL_API_URL,
    sentryDsn: parsed.data.VITE_SENTRY_DSN,
    appEnv: parsed.data.VITE_APP_ENV,
    release: parsed.data.VITE_RELEASE,
    siteUrl: parsed.data.PUBLIC_SITE_URL,
  };
};
