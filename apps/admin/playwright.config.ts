import { defineConfig, devices } from '@playwright/test';

// The console's browser tests. The app is built and served as it ships; no API is needed
// for the design gallery, which uses sample data only.
const PORT = 5183;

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
  webServer: {
    command: `pnpm exec vite build && pnpm exec vite preview --port ${PORT}`,
    url: `http://localhost:${PORT}/_design`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    env: {
      // Nothing listens here: the gallery must work with the API unreachable.
      VITE_API_URL: 'http://localhost:4000',
      VITE_APP_ENV: 'local',
    },
  },
});
