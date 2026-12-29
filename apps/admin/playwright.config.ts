import { defineConfig, devices } from '@playwright/test';

// The console's browser tests. The app is built and served as it ships; no API is needed
// for the design gallery, which uses sample data only.
const PORT = 5183;

// P-1088: a second build with a Sentry DSN that points nowhere, served beside the first, because
// a Vite setting is fixed at build time (as the web app's suite does). The tests answer every
// Sentry request themselves, so nothing leaves the machine. Its port follows PORT.
const DSN_PORT = PORT + 1;
export const SENTRY_DSN = 'https://e2epublickey@sentry.e2e.invalid/2';
/** What the build with a DSN is told about itself, and must repeat on every report. */
export const SENTRY_APP_ENV = 'staging';
export const SENTRY_RELEASE = 'e2e0000000000000000000000000000000000000';
export const APP_WITH_SENTRY_URL = `http://localhost:${DSN_PORT}`;
// Inside node_modules, so it is ignored and never mistaken for the shipped `dist`.
const SENTRY_OUT_DIR = 'node_modules/.e2e-sentry-on';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  // One worker per core on CI (GitHub's public-repository runner has four); two on a shared
  // laptop. The suite is fully parallel: each test opens its own page on the static gallery.
  workers: process.env.CI ? 4 : 2,
  reporter: process.env.CI ? [['github'], ['list']] : 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
    ...devices['Desktop Chrome'],
    viewport: { width: 1280, height: 800 },
  },
  // Both previews serve the same project side by side, so each skips Vite 8.4's one-preview-per-
  // project lock (P-1138).
  webServer: [
    {
      command: `pnpm exec vite build && pnpm exec vite preview --port ${PORT} --bypass-lock`,
      url: `http://localhost:${PORT}/_design`,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      env: {
        // Nothing listens here: the gallery must work with the API unreachable.
        VITE_API_URL: 'http://localhost:4000',
        VITE_APP_ENV: 'local',
        // Error reporting off, as every environment runs until its DSN exists.
        VITE_ADMIN_SENTRY_DSN: '',
        VITE_RELEASE: '',
      },
    },
    {
      command: `pnpm exec vite build --outDir ${SENTRY_OUT_DIR} --emptyOutDir && pnpm exec vite preview --outDir ${SENTRY_OUT_DIR} --port ${DSN_PORT} --strictPort --bypass-lock`,
      url: `${APP_WITH_SENTRY_URL}/_design`,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      env: {
        VITE_API_URL: 'http://localhost:4000',
        VITE_APP_ENV: SENTRY_APP_ENV,
        VITE_ADMIN_SENTRY_DSN: SENTRY_DSN,
        VITE_RELEASE: SENTRY_RELEASE,
      },
    },
  ],
});
