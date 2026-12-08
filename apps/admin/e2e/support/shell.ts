import { expect, type Page } from '@playwright/test';
import { fontsReady } from './fonts';

export type Environment = 'local' | 'dev' | 'demo' | 'staging' | 'production';

// The shell reads GET /health only (stage A). The API is answered here, so no server is needed.
export const openShell = async (
  page: Page,
  path = '/overview',
  options: { theme?: 'light' | 'dark'; environment?: Environment | 'down' } = {},
) => {
  const environment = options.environment ?? 'staging';
  await page.addInitScript(({ theme }) => {
    if (theme) localStorage.setItem('mm-theme', theme);
  }, options);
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
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
};
