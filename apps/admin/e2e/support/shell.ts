import { expect, type Page } from '@playwright/test';
import { fakeConsoleApi } from './console-api';
import { fontsReady } from './fonts';

export type Environment = 'local' | 'dev' | 'demo' | 'staging' | 'production';

/** Answers `/health` and `/ready`, which the console reads from the API host. */
export const mockSystem = async (page: Page, environment: Environment | 'down' = 'staging') => {
  await page.route('http://localhost:4000/health', (route) =>
    environment === 'down'
      ? route.abort()
      : route.fulfill({
          json: {
            status: 'ok',
            service: 'api',
            version: '0.1.0',
            environment,
            time: '2026-01-01T00:00:00.000Z',
          },
          headers: { 'access-control-allow-origin': '*' },
        }),
  );
  await page.route('http://localhost:4000/ready', (route) =>
    environment === 'down'
      ? route.abort()
      : route.fulfill({
          json: {
            status: 'ready',
            checks: {
              database: { status: 'up', latency_ms: 2 },
              redis: { status: 'up', latency_ms: 1 },
            },
          },
          headers: { 'access-control-allow-origin': '*' },
        }),
  );
};

// The shell reads GET /health and, for the guard, GET /admin/v1/me. Both are answered here,
// so no server is needed: the admin is signed in unless the test set up its own session.
export const openShell = async (
  page: Page,
  path = '/overview',
  options: {
    theme?: 'light' | 'dark';
    environment?: Environment | 'down';
    /** False when the test has already called `fakeConsoleApi`. */
    session?: boolean;
  } = {},
) => {
  await page.addInitScript(({ theme }) => {
    if (theme) localStorage.setItem('mm-theme', theme);
  }, options);
  await mockSystem(page, options.environment ?? 'staging');
  if (options.session !== false) await fakeConsoleApi(page);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
};
