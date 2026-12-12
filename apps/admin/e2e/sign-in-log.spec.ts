import { expect, test, type Page } from '@playwright/test';
import { WIDTHS, violations } from './support/axe';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { answerRbac } from './support/rbac';
import { mockSystem } from './support/shell';
import { answerSignInLog, signInLogQueries } from './support/sign-in-log';

// Admin spec A03, board A03e: the sign-in log (MOD-01-ADM-followup-sign-in-log, P-0373).
// `/admin/v1` is answered by `support/console-api.ts` with the made-up attempts of
// `support/sign-in-log.ts`. Times are read in Lagos (UTC+1), the admin's own zone here.
test.use({ timezoneId: 'Africa/Lagos' });

const READER = ['audit.read', 'admins.read'];

const open = async (
  page: Page,
  path: string,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  options: { theme?: 'light' | 'dark' } & Parameters<typeof answerSignInLog>[1] = {},
) => {
  const { theme, ...log } = options;
  await page.addInitScript((value) => {
    if (value) localStorage.setItem('mm-theme', value);
  }, theme);
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: READER, ...initial });
  answerRbac(console);
  answerSignInLog(console, log);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};

test.describe('sign-in log', () => {
  test('lists every attempt newest first, with who, step, result, why, network and browser', async ({
    page,
  }) => {
    const console = await open(page, '/access/sign-in-log');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sign-in log');
    await expect(
      page.getByText('Every sign-in attempt to the console, successful or not.'),
    ).toBeVisible();
    await expect(page.getByText('Read-only', { exact: true })).toBeVisible();
    const crumbs = page.getByRole('navigation', { name: 'Breadcrumbs' });
    await expect(crumbs).toContainText('Admin & Access');
    await expect(crumbs.getByRole('link', { name: 'Sessions & security' })).toHaveAttribute(
      'href',
      '/access/sessions',
    );
    await expect(
      page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Sign-in log' }),
    ).toHaveAttribute('aria-current', 'page');
    // No filters and no export: the API has neither (GAP-MOD01-64, GAP-MOD01-65).
    await expect(page.getByRole('search')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /export/i })).toHaveCount(0);

    const table = page.getByTestId('sign-in-log.table');
    const headers = table.getByRole('columnheader');
    await expect(headers.first()).toHaveText(/^Time \(.+\)$/);
    for (const name of ['Admin', 'Step', 'Result', 'Why it failed', 'Network', 'Browser']) {
      await expect(table.getByRole('columnheader', { name, exact: true })).toBeVisible();
    }
    await expect(table.getByRole('row')).toHaveCount(5);

    const first = table.getByRole('row').nth(1);
    await expect(first).toContainText('12 Dec 2026, 10:14:05');
    await expect(first).toContainText('Bola Admin');
    await expect(first).toContainText('Second factor');
    await expect(first).toContainText('Success');
    await expect(first).toContainText('102.89.34.0/24');
    await expect(first).toContainText('Lagos, NG');
    await expect(first).toContainText('Safari · iPhone');
    await expect(first.locator('time')).toHaveAttribute('title', '12 Dec 2026, 09:14:05 UTC');

    const unknown = table.getByRole('row').nth(3);
    await expect(unknown).toContainText('Unknown email');
    await expect(unknown).toContainText('Password');
    await expect(unknown).toContainText('Failed');
    await expect(unknown).toContainText('Wrong email or password');
    await expect(unknown).toContainText('2001:db8:abcd::/48');
    await expect(unknown).toContainText('curl');
    await expect(unknown.getByText('2001:db8:abcd::/48')).toHaveAttribute(
      'title',
      '2001:db8:abcd:12::1',
    );

    const deleted = table.getByRole('row').nth(4);
    await expect(deleted).toContainText('An admin');
    await expect(deleted).toContainText('Wrong or already used code');
    await expect(deleted).toContainText('Chrome · macOS');

    await expect(page.getByText('Showing 4 · newest first')).toBeVisible();
    const [query] = signInLogQueries(console);
    expect(query?.get('sort')).toBe('created_at:desc');
    expect(query?.get('limit')).toBe('50');
    expect(query?.has('cursor')).toBe(false);
  });

  test('pages with Previous and Next by the API cursor', async ({ page }) => {
    const console = await open(page, '/access/sign-in-log');
    const table = page.getByTestId('sign-in-log.table');
    const previous = page.getByRole('button', { name: 'Previous' });
    const next = page.getByRole('button', { name: 'Next' });
    await expect(previous).toBeDisabled();
    await next.click();

    await expect(table.getByRole('row')).toHaveCount(2);
    const older = table.getByRole('row').nth(1);
    await expect(older).toContainText('Invite');
    // A code the console has no words for is shown as the API wrote it.
    await expect(older).toContainText('brand_new_reason');
    await expect(page.getByText('Showing 1 · newest first')).toBeVisible();
    await expect(next).toBeDisabled();
    expect(signInLogQueries(console).at(-1)?.get('cursor')).toBe('1');

    await previous.click();
    await expect(table.getByRole('row')).toHaveCount(5);
    expect(signInLogQueries(console).at(-1)?.get('cursor')).toBe('0');
  });

  test('says when there is nothing yet', async ({ page }) => {
    await open(page, '/access/sign-in-log', {}, { pages: [[]] });
    await expect(page.getByTestId('sign-in-log.empty')).toContainText('No sign-in attempts yet.');
    await expect(page.getByTestId('sign-in-log.table')).toHaveCount(0);
  });

  test('a failed read says so, with the request id and Try again', async ({ page }) => {
    const console = await open(page, '/access/sign-in-log', {}, { fail: true });
    const alert = page.getByRole('alert').filter({ hasText: "The sign-in log didn't load." });
    await expect(alert).toBeVisible();
    await expect(alert).toContainText('req_test_0001');
    const before = signInLogQueries(console).length;
    await alert.getByRole('button', { name: 'Try again' }).click();
    await expect.poll(() => signInLogQueries(console).length).toBe(before + 1);
  });

  test('without admins.read, shows "An admin" for every known admin', async ({ page }) => {
    await open(page, '/access/sign-in-log', { permissions: ['audit.read'] });
    const first = page.getByTestId('sign-in-log.table').getByRole('row').nth(1);
    await expect(first).toContainText('An admin');
  });

  test('the network follows admin.alerts.prefix when the admin may read remote config', async ({
    page,
  }) => {
    await open(
      page,
      '/access/sign-in-log',
      { permissions: [...READER, 'config.remote'] },
      { prefix: { v4: 16, v6: 32 } },
    );
    const table = page.getByTestId('sign-in-log.table');
    await expect(table.getByRole('row').nth(1)).toContainText('102.89.0.0/16');
    await expect(table.getByRole('row').nth(3)).toContainText('2001:db8::/32');
  });

  test('without config.remote, uses the seeded prefix and asks remote config nothing', async ({
    page,
  }) => {
    const console = await open(page, '/access/sign-in-log');
    await expect(page.getByTestId('sign-in-log.table').getByRole('row').nth(1)).toContainText(
      '102.89.34.0/24',
    );
    expect(console.state.calls.filter((call) => call.path.includes('/config/remote'))).toEqual([]);
  });

  test('without audit.read, the shell says the page is not theirs and asks the API nothing', async ({
    page,
  }) => {
    const console = await open(page, '/access/sign-in-log', { permissions: ['admins.read'] });
    await expect(page.getByTestId('shell.access.denied')).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("You can't open this page");
    expect(signInLogQueries(console)).toHaveLength(0);
    await expect(
      page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Sign-in log' }),
    ).toHaveCount(0);
  });

  test('shows as cards on a phone', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await open(page, '/access/sign-in-log');
    await expect(page.getByText('Wrong email or password')).toBeVisible();
  });
});

test.describe('sessions and security tabs', () => {
  test('link Sessions and the Sign-in log, marking the current page', async ({ page }) => {
    await open(page, '/access/sessions');
    const tabs = page.getByRole('navigation', { name: 'Sessions and security pages' });
    await expect(tabs.getByRole('link')).toHaveText(['Sessions', 'Sign-in log']);
    await expect(tabs.getByRole('link', { name: 'Sessions' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await tabs.getByRole('link', { name: 'Sign-in log' }).click();
    await expect(page).toHaveURL(/\/access\/sign-in-log$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sign-in log');
    await expect(tabs.getByRole('link', { name: 'Sign-in log' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  test('are not shown to an admin who may open only Sessions', async ({ page }) => {
    await open(page, '/access/sessions', { permissions: [] });
    await expect(page.getByTestId('security.tabs')).toHaveCount(0);
  });
});

test.describe('sign-in log accessibility', () => {
  for (const path of ['/access/sign-in-log', '/access/sessions']) {
    for (const theme of ['light', 'dark'] as const) {
      test(`${path} has no violations in the ${theme} theme`, async ({ page }) => {
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: 900 });
          await open(page, path, {}, { theme });
          expect(await violations(page)).toEqual([]);
        }
      });
    }
  }
});
