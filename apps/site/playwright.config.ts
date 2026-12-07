import { defineConfig } from '@playwright/test';

// Browser tests for the website [1MM-STD-01 §3.6]. By default they run against the local build
// (apps/site/dist, served with its _headers by e2e/serve.mjs). Set SITE_BASE_URL to check a
// deployed preview instead.
const port = 4322;
const deployed = process.env.SITE_BASE_URL;

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  // Two workers everywhere: the machine is shared with other suites (1MM-EXE-01 §2).
  workers: 2,
  reporter: process.env.CI ? [['github'], ['list']] : 'list',
  use: {
    baseURL: deployed ?? `http://localhost:${port}`,
    browserName: 'chromium',
    trace: 'retain-on-failure',
  },
  webServer: deployed
    ? undefined
    : {
        command: 'node e2e/serve.mjs',
        port,
        env: { PORT: String(port) },
        reuseExistingServer: !process.env.CI,
      },
});
