import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests for the billing web app (1MM-STD-01 section 3.5): the production build,
 * served by `vite preview`, at phone and desktop widths in light and dark.
 *
 * Two builds run side by side, because a Vite setting is fixed at build time: one with no
 * Sentry DSN (how every environment runs until its DSN exists) and one with a DSN that points
 * nowhere. The tests answer every API and Sentry request themselves, so nothing leaves the
 * machine and no env file is read.
 */
export const API_URL = 'https://api.e2e.invalid';
export const SENTRY_DSN = 'https://e2epublickey@sentry.e2e.invalid/1';
/** What the build with a DSN is told about itself, and must repeat on every report. */
export const APP_ENV = 'staging';
export const RELEASE = 'e2e0000000000000000000000000000000000000';
export const APP_URL = 'http://localhost:4174';
export const APP_WITH_SENTRY_URL = 'http://localhost:4175';
/** The website's address, so sign-in shows "Create an account" (Q2). */
export const SITE_URL = 'https://site.e2e.invalid';

// The builds are served side by side from one project, so each preview skips Vite 8.4's
// one-preview-per-project lock (P-1138).
const server = (port: number, outDir: string, sentry: Record<string, string>) => ({
  command: `vite build --outDir ${outDir} --emptyOutDir && vite preview --outDir ${outDir} --port ${port} --strictPort --bypass-lock`,
  url: `http://localhost:${port}`,
  env: {
    VITE_API_URL: API_URL,
    VITE_SENTRY_DSN: '',
    VITE_APP_ENV: '',
    VITE_RELEASE: '',
    PUBLIC_SITE_URL: SITE_URL,
    ...sentry,
  },
  reuseExistingServer: false,
  timeout: 120_000,
});

const sizes = {
  phone: { width: 375, height: 812 },
  desktop: { width: 1280, height: 800 },
} as const;

export default defineConfig({
  testDir: './e2e',
  outputDir: './dist/e2e-results',
  fullyParallel: true,
  // Two builds and their servers are already running; two browsers at a time is enough.
  workers: 2,
  forbidOnly: Boolean(process.env.CI),
  // Flake policy (1MM-STD-01 section 4.3, DEC-004): one retry in CI, none locally.
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['list']] : 'list',
  use: { baseURL: APP_URL, trace: 'on-first-retry' },
  projects: [
    ...(['phone', 'desktop'] as const).flatMap((size) =>
      (['light', 'dark'] as const).map((colorScheme) => ({
        name: `${size}-${colorScheme}`,
        use: { ...devices['Desktop Chrome'], viewport: sizes[size], colorScheme },
      })),
    ),
  ],
  webServer: [
    server(4174, 'dist/e2e-sentry-off', {}),
    server(4175, 'dist/e2e-sentry-on', {
      VITE_SENTRY_DSN: SENTRY_DSN,
      VITE_APP_ENV: APP_ENV,
      VITE_RELEASE: RELEASE,
    }),
  ],
});
