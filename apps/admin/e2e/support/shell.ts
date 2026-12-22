import { expect, type Page } from '@playwright/test';
import { NAVIGATION } from '../../src/shell/navigation';
import { fakeConsoleApi, type FakeState } from './console-api';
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

/**
 * Every view permission of the navigation: what `GET /me` lists for a super admin, who holds
 * them all. The shell shows only the pages whose permission the admin holds (A04, stage B).
 */
export const ALL_VIEW_PERMISSIONS = [
  ...new Set(
    NAVIGATION.flatMap((group) =>
      group.items.flatMap((item) => [
        ...(item.permission ? [item.permission] : []),
        ...(item.alsoFor ?? []),
      ]),
    ),
  ),
];

// The shell reads GET /health and, for the guard, GET /admin/v1/me. Both are answered here,
// so no server is needed: the admin is a super admin who may open every page, unless the test
// set up its own session or passes `console`.
export const openShell = async (
  page: Page,
  path = '/overview',
  options: {
    theme?: 'light' | 'dark';
    environment?: Environment | 'down';
    /** False when the test has already called `fakeConsoleApi`. */
    session?: boolean;
    /** The fake console's state, over a super admin's. */
    console?: Partial<Omit<FakeState, 'calls'>>;
  } = {},
) => {
  await page.addInitScript(({ theme }) => {
    if (theme) localStorage.setItem('mm-theme', theme);
  }, options);
  await mockSystem(page, options.environment ?? 'staging');
  if (options.session !== false) {
    const environment = options.environment;
    await fakeConsoleApi(page, {
      permissions: ALL_VIEW_PERMISSIONS,
      ...(environment && environment !== 'down' ? { environment } : {}),
      ...options.console,
    });
  }
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
};
