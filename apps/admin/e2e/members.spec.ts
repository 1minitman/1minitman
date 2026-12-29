import { expect, test, type Page } from '@playwright/test';
import { answerApprovals } from './support/approvals';
import { WIDTHS, violations } from './support/axe';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { ADA_EMAIL, MEMBER_ADA, MEMBER_KOFI, answerMembers } from './support/members';
import { answerRbac } from './support/rbac';
import { mockSystem } from './support/shell';

// Admin spec A09 `/members` (MOD-05-ADM-01, P-0688). `/admin/v1` is answered by
// `support/console-api.ts` with the made-up members of `support/members.ts`.

const READER = ['users.read'];

const open = async (
  page: Page,
  path: string,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  theme?: 'light' | 'dark',
) => {
  await page.addInitScript((value) => {
    if (value) localStorage.setItem('mm-theme', value);
  }, theme);
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: READER, ...initial });
  answerRbac(console);
  answerApprovals(console);
  answerMembers(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};

const directoryCalls = (console: Awaited<ReturnType<typeof open>>) =>
  console.state.calls.filter((call) => call.method === 'GET' && call.path === '/admin/v1/members');
const searchCalls = (console: Awaited<ReturnType<typeof open>>) =>
  console.state.calls.filter(
    (call) => call.method === 'POST' && call.path === '/admin/v1/members/search',
  );

test.describe('member directory', () => {
  test('lists members newest first with the A09 columns, the age only, no contact detail, and an erased row', async ({
    page,
  }) => {
    const console = await open(page, '/members');
    const table = page.getByTestId('members.table');
    await expect(table.getByRole('row')).toHaveCount(4);
    await expect(table).toContainText('Adaeze, 29');
    await expect(table).toContainText('2e3f4a5b');
    await expect(table).toContainText('Accra, GH');
    await expect(page.getByTestId('members.erased')).toHaveText('Erased on 2026-12-10');
    await expect(page.locator('main')).not.toContainText('@');
    const [first] = directoryCalls(console);
    expect(new URLSearchParams(first!.query).get('sort')).toBe('created_at:desc');
    expect(new URLSearchParams(first!.query).get('limit')).toBe('50');
    // Rows open nothing until the A10 screen lands (P-0689): no link in any cell.
    await expect(table.getByRole('link')).toHaveCount(0);
  });

  test('an exact email finds its member; a partial one finds nothing and says why', async ({
    page,
  }) => {
    const console = await open(page, '/members');
    const search = page.getByRole('searchbox', { name: 'Search members' });
    await search.fill(ADA_EMAIL);
    await expect(page.getByTestId('members.table').getByRole('row')).toHaveCount(2);
    // The email is searched but never put in the URL or the browser history, nor in any
    // request URL: it goes in the body of POST /members/search (GAP-MOD05-18).
    expect(page.url()).not.toContain('example.test');
    expect(page.url()).not.toContain('q=');
    expect(searchCalls(console).map((call) => call.body)).toContainEqual({ q: ADA_EMAIL });
    expect(searchCalls(console).every((call) => !call.query.includes('q='))).toBe(true);
    await search.fill('ada@');
    await expect(page.getByTestId('members.empty')).toContainText(
      'A partial email or phone number finds nothing',
    );
    await expect
      .poll(() => searchCalls(console).map((call) => call.body))
      .toContainEqual({ q: 'ada@' });
    // A phone without its "+" is kept out of URLs too.
    await search.fill('0801 234 5678');
    await expect
      .poll(() => searchCalls(console).map((call) => call.body))
      .toContainEqual({ q: '0801 234 5678' });
    await expect(page.getByTestId('members.empty')).toBeVisible();
    for (const call of console.state.calls) {
      const where = decodeURIComponent(`${call.path}?${call.query}`);
      expect({ where, email: where.includes('example.test') }).toEqual({ where, email: false });
      expect({ where, phone: /0801\s?234/.test(where) }).toEqual({ where, phone: false });
    }
    expect(page.url()).not.toContain('0801');
  });

  test('filters live in the URL, show as chips, and clear', async ({ page }) => {
    await open(page, '/members');
    await page.getByRole('button', { name: 'More filters' }).click();
    await page.getByTestId('members.filter-status-restricted').check();
    await page.getByTestId('members.filter-apply').click();
    await page.getByRole('button', { name: 'Close' }).click();
    await expect(page).toHaveURL(/status=/);
    await expect(page.getByText('Status: restricted')).toBeVisible();
    const table = page.getByTestId('members.table');
    await expect(table.getByRole('row')).toHaveCount(2);
    await expect(table).toContainText('Kofi');
    await page.getByRole('button', { name: 'Clear all' }).click();
    await expect(page).not.toHaveURL(/status=/);
    await expect(table.getByRole('row')).toHaveCount(4);
  });

  test('P-1207: the order offers sign-up, last active and nickname either way, kept in the URL and sent as the sort', async ({
    page,
  }) => {
    const console = await open(page, '/members');
    const order = page.getByTestId('members.order');
    await expect(order.locator('option')).toHaveText([
      'Newest sign-ups first',
      'Oldest sign-ups first',
      'Recently active first',
      'Least recently active first',
      'Nickname A to Z',
      'Nickname Z to A',
    ]);
    const lastSort = () =>
      new URLSearchParams(directoryCalls(console).at(-1)?.query ?? '').get('sort');
    for (const [value, sort] of [
      ['active_desc', 'last_active_at:desc'],
      ['active_asc', 'last_active_at:asc'],
      ['nickname_asc', 'nickname:asc'],
      ['nickname_desc', 'nickname:desc'],
    ] as const) {
      await order.selectOption(value);
      await expect(page).toHaveURL(new RegExp(`[?&]order=${value}(&|$)`));
      await expect.poll(lastSort).toBe(sort);
    }
    // The order is not a filter: Clear all keeps it, and a reload reads it back from the URL.
    await page.getByRole('button', { name: 'More filters' }).click();
    await page.getByTestId('members.filter-status-restricted').check();
    await page.getByTestId('members.filter-apply').click();
    await page.getByRole('button', { name: 'Close' }).click();
    await page.getByRole('button', { name: 'Clear all' }).click();
    await expect(page).toHaveURL(/order=nickname_desc/);
    await page.reload();
    await expect(order).toHaveValue('nickname_desc');
    await expect.poll(lastSort).toBe('nickname:desc');
    await order.selectOption('desc');
    await expect(page).not.toHaveURL(/order=/);
    await expect.poll(lastSort).toBe('created_at:desc');
  });

  test('Clear all takes a typed search and the filters off the address (P-1108)', async ({
    page,
  }) => {
    await open(page, '/members');
    await page.getByRole('button', { name: 'More filters' }).click();
    await page.getByTestId('members.filter-status-restricted').check();
    await page.getByTestId('members.filter-apply').click();
    await page.getByRole('button', { name: 'Close' }).click();
    await page.getByRole('searchbox').first().fill('kofi');
    await expect(page).toHaveURL(/q=kofi/);
    await page.getByRole('button', { name: 'Clear all' }).click();
    await expect(page).not.toHaveURL(/[?&](q|status)=/);
    await expect(page.getByRole('searchbox').first()).toHaveValue('');
  });

  test('without users.read: the console refuses the page and nothing is read', async ({ page }) => {
    const console = await open(page, '/members', { permissions: [] });
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("You can't open this page");
    expect(directoryCalls(console)).toEqual([]);
  });

  test('bulk actions show only with their permission; export selected is sent for approval with a reason and a key', async ({
    page,
  }) => {
    await open(page, '/members');
    await expect(page.getByTestId('members.bulk')).toHaveCount(0);

    const console = await open(page, '/members', {
      permissions: [...READER, 'users.export', 'sessions.revoke'],
    });
    await page.getByRole('checkbox', { name: /Select Adaeze/ }).check();
    await page.getByRole('checkbox', { name: /Select Kofi/ }).check();
    await expect(page.getByTestId('members.bulk')).toContainText('2 selected (at most 50)');
    await page.getByTestId('members.bulk-export').click();
    await page.getByRole('textbox', { name: /Reason/ }).fill('Quarterly safety review sample');
    await page.getByRole('button', { name: 'Send for approval' }).click();
    await expect(page.getByText('Sent for approval.', { exact: false })).toBeVisible();
    expect(console.sent('POST /admin/v1/members/exports')).toEqual([
      { member_ids: [MEMBER_ADA, MEMBER_KOFI], reason: 'Quarterly safety review sample' },
    ]);
    expect(console.keys('POST /admin/v1/members/exports')[0]).toBeTruthy();
  });

  for (const theme of ['light', 'dark'] as const) {
    test(`no axe violations at every width (${theme})`, async ({ page }) => {
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 900 });
        await open(page, '/members', { permissions: [...READER, 'users.export'] }, theme);
        expect(await violations(page)).toEqual([]);
      }
    });
  }
});
