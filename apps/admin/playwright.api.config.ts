import { defineConfig, devices } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { API_PORT, BREACHED_PASSWORD_SHA1, CONSOLE_ORIGIN, RANGE_PORT } from './e2e-api/settings';

// The console against the real local API (MOD-01-ADM-01-followup-real-api-e2e): `pnpm e2e:api`.
// It needs the local PostgreSQL and Redis of `.env.development`, migrated (`pnpm db:migrate`,
// `pnpm db:roles`). Three servers are started here: a stand-in for the breached-password range
// API, the API itself, and the built console. No secret is read: the field-encryption key is
// made for this run and kept in memory only. The fake-API suite (`pnpm e2e`) is separate.
const apiEnv = {
  APP_ENV: 'local',
  API_PORT: String(API_PORT),
  CORS_ALLOWED_ORIGINS: CONSOLE_ORIGIN,
  ADMIN_CONSOLE_ORIGIN: CONSOLE_ORIGIN,
  FIELD_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  PWNED_RANGE_URL: `http://127.0.0.1:${RANGE_PORT}/range/`,
};

export default defineConfig({
  testDir: './e2e-api',
  // One journey, in order: each step needs the account state the step before left.
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: 0,
  // Authenticator codes are single-use, so the journey waits for a new 30-second step at times.
  timeout: 5 * 60_000,
  reporter: process.env.CI ? [['github'], ['list']] : 'list',
  use: {
    baseURL: CONSOLE_ORIGIN,
    // No trace: it would keep the password, the authenticator secret and the recovery codes.
    trace: 'off',
    screenshot: 'off',
    actionTimeout: 15_000,
    ...devices['Desktop Chrome'],
    viewport: { width: 1280, height: 800 },
  },
  webServer: [
    {
      command: 'node e2e-api/range-server.mjs',
      url: `http://127.0.0.1:${RANGE_PORT}/range/00000`,
      reuseExistingServer: false,
      env: { E2E_RANGE_PORT: String(RANGE_PORT), E2E_BREACHED_SHA1: BREACHED_PASSWORD_SHA1 },
    },
    {
      command:
        'pnpm --filter @1minitman/api exec bun --env-file=../../.env.development src/main.ts',
      url: `http://localhost:${API_PORT}/health`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: apiEnv,
    },
    {
      command:
        'pnpm exec vite build -c e2e-api/vite.config.ts && pnpm exec vite preview -c e2e-api/vite.config.ts',
      url: `${CONSOLE_ORIGIN}/sign-in`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: { VITE_API_URL: `http://localhost:${API_PORT}`, VITE_APP_ENV: 'local' },
    },
  ],
});
