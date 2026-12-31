import { expect, test, type Page } from '@playwright/test';
import { GOOD_CODE } from './support/console-api';
import { WIDTHS, violations } from './support/axe';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { OTHER_ADMIN_ID } from './support/console-api';
import { answerRbac } from './support/rbac';
import { mockSystem } from './support/shell';
import { answerSignInLog, signInLogQueries } from './support/sign-in-log';

// Admin spec A03, board A03e: the sign-in log (MOD-01-ADM-followup-sign-in-log, P-0373).
// `/admin/v1` is answered by `support/console-api.ts` with the made-up attempts of
// `support/sign-in-log.ts`, which applies the list's filters (TRX-201). Times are read in Lagos
// (UTC+1), the admin's own zone here. The page's clock stands at 10:00 UTC on 12 Dec 2026, an
// hour after the newest made-up attempt, so the default "Last 24 hours" holds both pages.
test.use({ timezoneId: 'Africa/Lagos' });

const NOW = new Date('2026-12-12T10:00:00.000Z');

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
  await page.clock.install({ time: NOW });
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
  test('P-1349 (GAP-MOD00-05): the time column follows the console display zone from GET /me, not the browser zone', async ({
    page,
  }) => {
    // The browser is in Lagos here (WAT); the admin setting names another zone.
    await open(page, '/access/sign-in-log', { displayTimezone: 'Asia/Tokyo' });
    await expect(page.getByRole('columnheader', { name: 'Time (GMT+9)' })).toBeVisible();
  });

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
    // No export: the API has none (GAP-MOD01-65).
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
    await expect(table.locator('caption')).toHaveText(
      'Last 24 hours · 4 attempts shown · newest first',
    );
    const [query] = signInLogQueries(console);
    expect(query?.get('sort')).toBe('created_at:desc');
    expect(query?.get('limit')).toBe('50');
    expect(query?.has('cursor')).toBe(false);
    // The default period, the last 24 hours to the page's clock; no other filter.
    // The clock runs on from NOW, so `to` is a moment after it and `from` a day before `to`.
    const to = Date.parse(query?.get('to') ?? '');
    expect(to - NOW.getTime()).toBeGreaterThanOrEqual(0);
    expect(to - NOW.getTime()).toBeLessThan(60_000);
    expect(to - Date.parse(query?.get('from') ?? '')).toBe(86_400_000);
    for (const name of ['success', 'step', 'admin_id', 'network']) {
      expect(query?.has(name)).toBe(false);
    }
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

  test('names come from the API first, then the admin list, then "An admin"', async ({ page }) => {
    await open(page, '/access/sign-in-log', { permissions: ['audit.read'] });
    const rows = page.getByTestId('sign-in-log.table').getByRole('row');
    // The API's name needs no admins.read (GAP-MOD01-66).
    await expect(rows.nth(1)).toContainText('Bola Admin');
    // No name from the API and no admin list to look it up in.
    await expect(rows.nth(2)).toContainText('An admin');
  });

  test('with admins.read, a row the API sent no name for takes it from the admin list', async ({
    page,
  }) => {
    await open(page, '/access/sign-in-log');
    await expect(page.getByTestId('sign-in-log.table').getByRole('row').nth(2)).toContainText(
      'Bola Admin',
    );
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

  test('P-1015: a prefix read refused with reauth_required says so; once confirmed, the network follows it', async ({
    page,
  }) => {
    await open(
      page,
      '/access/sign-in-log',
      { permissions: [...READER, 'config.remote'] },
      { prefix: { v4: 16, v6: 32 }, prefixNeedsStepUp: true },
    );
    const table = page.getByTestId('sign-in-log.table');
    // The list loads; only the prefix is refused, and the page says so above the filters.
    await expect(table.getByRole('row').nth(1)).toContainText('102.89.34.0/24');
    const gate = page.getByTestId('step_up.gate');
    await expect(gate).toHaveCount(1);
    await gate.getByTestId('step_up.gate_confirm').click();
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();
    await expect(gate).toHaveCount(0);
    await expect(table.getByRole('row').nth(1)).toContainText('102.89.0.0/16');
  });

  test('P-1015: one confirm reads again every read refused for want of a fresh check, the list and the prefix', async ({
    page,
  }) => {
    await open(
      page,
      '/access/sign-in-log',
      { permissions: [...READER, 'config.remote'], recentlyVerified: false },
      { prefix: { v4: 16, v6: 32 } },
    );
    // Both reads are refused: the list's gate and the prefix's gate.
    const gate = page.getByTestId('step_up.gate');
    await expect(gate).toHaveCount(2);
    // Confirming from the list's gate (which reads the list again) reads the prefix again too.
    await gate.last().getByTestId('step_up.gate_confirm').click();
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();
    await expect(gate).toHaveCount(0);
    await expect(page.getByTestId('sign-in-log.table').getByRole('row').nth(1)).toContainText(
      '102.89.0.0/16',
    );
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

test.describe('sign-in log filters', () => {
  const last = (console: Awaited<ReturnType<typeof open>>) => signInLogQueries(console).at(-1);

  test('the toolbar: search, Result, period and step, as the board has them', async ({ page }) => {
    await open(page, '/access/sign-in-log');
    const toolbar = page.getByRole('search', { name: 'Filter sign-in attempts' });
    await expect(
      toolbar.getByRole('searchbox', { name: 'Search by admin or network' }),
    ).toHaveAttribute('placeholder', 'Search by admin or network');
    const result = toolbar.getByRole('group', { name: 'Result' });
    await expect(result.getByRole('button')).toHaveText(['All', 'Failed', 'Successful']);
    await expect(result.getByRole('button', { name: 'All' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    const period = toolbar.getByRole('combobox', { name: 'Period' });
    await expect(period.locator('option:checked')).toHaveText('Last 24 hours');
    await expect(period.locator('option')).toHaveText([
      'Last 24 hours',
      'Today',
      '7 days',
      '30 days',
      'Any time',
    ]);
    const step = toolbar.getByRole('combobox', { name: 'Step' });
    await expect(step.locator('option:checked')).toHaveText('Step: any');
    await expect(step.locator('option')).toHaveText([
      'Step: any',
      'Step: Password',
      'Step: Second factor',
      'Step: Invite',
    ]);
  });

  test('Result sends success, keeps it in the URL and says so in the caption', async ({ page }) => {
    const console = await open(page, '/access/sign-in-log');
    const table = page.getByTestId('sign-in-log.table');
    const result = page.getByRole('group', { name: 'Result' });
    await result.getByRole('button', { name: 'Failed' }).click();
    await expect(page).toHaveURL(/[?&]result=failed/);
    await expect.poll(() => last(console)?.get('success')).toBe('false');
    await expect(result.getByRole('button', { name: 'Failed' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(table.getByRole('row')).toHaveCount(3);
    await expect(table.locator('caption')).toHaveText(
      'Last 24 hours · 2 attempts shown · failed only · newest first',
    );

    await result.getByRole('button', { name: 'Successful' }).click();
    await expect.poll(() => last(console)?.get('success')).toBe('true');
    await expect(table.getByRole('row')).toHaveCount(3);

    await result.getByRole('button', { name: 'All' }).click();
    await expect(page).not.toHaveURL(/result=/);
    await expect.poll(() => last(console)?.has('success')).toBe(false);
  });

  test('the step and the period are sent, and "Any time" sends no range', async ({ page }) => {
    const console = await open(page, '/access/sign-in-log');
    await page.getByRole('combobox', { name: 'Step' }).selectOption('mfa');
    await expect(page).toHaveURL(/[?&]step=mfa/);
    await expect.poll(() => last(console)?.get('step')).toBe('mfa');
    await expect(page.getByTestId('sign-in-log.table').getByRole('row')).toHaveCount(3);

    const period = page.getByRole('combobox', { name: 'Period' });
    await period.selectOption('7d');
    await expect(page).toHaveURL(/[?&]period=7d/);
    // Today and the six days before it, from midnight in Lagos.
    await expect.poll(() => last(console)?.get('from')).toBe('2026-12-05T23:00:00.000Z');
    expect(last(console)?.get('step')).toBe('mfa');

    await period.selectOption('any');
    await expect(page).toHaveURL(/[?&]period=any/);
    await expect.poll(() => last(console)?.has('from')).toBe(false);
    expect(last(console)?.has('to')).toBe(false);

    await period.selectOption('24h');
    await expect(page).not.toHaveURL(/period=/);
    await page.getByRole('combobox', { name: 'Step' }).selectOption('');
    await expect(page).not.toHaveURL(/step=/);
  });

  test('a network searched for is sent as one', async ({ page }) => {
    const console = await open(page, '/access/sign-in-log');
    await page
      .getByRole('searchbox', { name: 'Search by admin or network' })
      .fill('2001:db8:abcd::/48');
    await expect.poll(() => last(console)?.get('network')).toBe('2001:db8:abcd::/48');
    const table = page.getByTestId('sign-in-log.table');
    await expect(table.getByRole('row')).toHaveCount(2);
    await expect(table.locator('caption')).toContainText('2001:db8:abcd::/48');
    expect(last(console)?.has('admin_id')).toBe(false);
    await expect(page).toHaveURL(/[?&]q=2001/);
  });

  test('a name sends the one admin it matches; several or none ask before searching', async ({
    page,
  }) => {
    const console = await open(page, '/access/sign-in-log');
    const box = page.getByRole('searchbox', { name: 'Search by admin or network' });
    await box.fill('bola');
    await expect.poll(() => last(console)?.get('admin_id')).toBe(OTHER_ADMIN_ID);
    expect(last(console)?.has('network')).toBe(false);

    // Every admin's name holds "admin": nothing is sent until one is picked.
    const before = signInLogQueries(console).length;
    await box.fill('admin');
    const several = page.getByTestId('sign-in-log.several');
    await expect(several).toContainText('“admin” matches more than one admin. Pick one:');
    const picks = several.getByRole('list', { name: 'Matching admins' }).getByRole('button');
    await expect(picks).toHaveText(['Bola Admin', 'Kemi Admin', 'Tobi Admin']);
    await expect(page.getByTestId('sign-in-log.table')).toHaveCount(0);
    expect(signInLogQueries(console)).toHaveLength(before);
    await picks.filter({ hasText: 'Bola Admin' }).click();
    await expect(box).toHaveValue('Bola Admin');
    await expect.poll(() => last(console)?.get('admin_id')).toBe(OTHER_ADMIN_ID);

    await box.fill('nobody');
    await expect(page.getByTestId('sign-in-log.no-match')).toContainText(
      'No admin or network matches “nobody”.',
    );
    await expect(page.getByTestId('sign-in-log.table')).toHaveCount(0);
  });

  test('without admins.read, a name search says names are limited to the admins it can see', async ({
    page,
  }) => {
    await open(page, '/access/sign-in-log?q=bola', { permissions: ['audit.read'] });
    await expect(page.getByTestId('sign-in-log.no-match')).toContainText(
      'Search by network, such as 102.89.34.0/24.',
    );
  });

  test('the URL round-trips: every filter is read back into the controls and the query', async ({
    page,
  }) => {
    const console = await open(
      page,
      '/access/sign-in-log?q=bola&result=failed&step=mfa&period=30d',
    );
    await expect(page.getByRole('searchbox', { name: 'Search by admin or network' })).toHaveValue(
      'bola',
    );
    await expect(
      page.getByRole('group', { name: 'Result' }).getByRole('button', { name: 'Failed' }),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(
      page.getByRole('combobox', { name: 'Period' }).locator('option:checked'),
    ).toHaveText('30 days');
    await expect(page.getByRole('combobox', { name: 'Step' }).locator('option:checked')).toHaveText(
      'Step: Second factor',
    );
    await expect.poll(() => last(console)?.get('admin_id')).toBe(OTHER_ADMIN_ID);
    const query = last(console);
    expect(query?.get('success')).toBe('false');
    expect(query?.get('step')).toBe('mfa');
    expect(query?.get('from')).toBe('2026-11-12T23:00:00.000Z');
    await expect(page.getByTestId('sign-in-log.empty')).toContainText(
      'No sign-in attempts match these filters.',
    );
  });

  test('unknown URL values are dropped, not sent', async ({ page }) => {
    const console = await open(page, '/access/sign-in-log?result=maybe&step=root&period=1y');
    await expect(page.getByTestId('sign-in-log.table')).toBeVisible();
    const query = last(console);
    for (const name of ['success', 'step']) expect(query?.has(name)).toBe(false);
    expect(query?.has('from')).toBe(true);
  });

  test('Clear all takes every filter off', async ({ page }) => {
    await open(page, '/access/sign-in-log?q=bola&result=failed');
    await page.getByRole('button', { name: 'Clear all' }).click();
    await expect(page).toHaveURL(/\/access\/sign-in-log$/);
  });

  test('changing a filter starts again from the first page', async ({ page }) => {
    const console = await open(page, '/access/sign-in-log');
    await page.getByRole('button', { name: 'Next' }).click();
    await expect.poll(() => last(console)?.get('cursor')).toBe('1');
    await page
      .getByRole('group', { name: 'Result' })
      .getByRole('button', { name: 'Failed' })
      .click();
    await expect.poll(() => last(console)?.get('success')).toBe('false');
    expect(last(console)?.has('cursor')).toBe(false);
    await expect(page.getByRole('button', { name: 'Previous' })).toBeDisabled();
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
  for (const path of [
    '/access/sign-in-log',
    '/access/sign-in-log?result=failed&step=mfa&period=7d',
    '/access/sign-in-log?q=admin',
    '/access/sessions',
  ]) {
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
