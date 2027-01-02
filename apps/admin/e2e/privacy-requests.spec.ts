import { expect, test, type Page } from '@playwright/test';
import { WIDTHS, violations } from './support/axe';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { answerLegalHolds } from './support/legal-holds';
import { answerDeletions } from './support/privacy-deletions';
import { REQUEST_MEMBER, answerPrivacyReads } from './support/privacy-reads';
import { answerRbac } from './support/rbac';
import { mockSystem } from './support/shell';

// A36 `/members/privacy`, the Requests tab (P-1451, TRX-1226; [ADM A36]): the privacy request
// register with its due dates, read only, under `privacy.requests`. The page's clock is fixed on
// 31 Dec 2026 12:00 so PR-1 is 12 days away and PR-2 three days overdue.

const REQUESTS_PERMISSION = ['privacy.requests'];
const LIST = '/admin/v1/privacy/requests';

const open = async (
  page: Page,
  path = '/members/privacy',
  initial: Partial<Omit<FakeState, 'calls'>> = {},
) => {
  await page.clock.install({ time: new Date('2026-12-31T12:00:00Z') });
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: REQUESTS_PERMISSION, ...initial });
  answerRbac(console);
  answerLegalHolds(console);
  answerDeletions(console);
  answerPrivacyReads(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};

const queries = (console: Awaited<ReturnType<typeof open>>) =>
  console.state.calls.filter((call) => call.path === LIST).map((call) => call.query);

test.describe('A36 requests (P-1451)', () => {
  test('the register opens first: reference, kind, requester, status, and the due date as a timer while open', async ({
    page,
  }) => {
    await open(page);
    await expect(page.getByTestId('privacy.tab-requests')).toHaveAttribute('aria-selected', 'true');
    const table = page.getByTestId('requests.table');
    await expect(table.getByTestId('requests.ref')).toHaveText(['PR-1', 'PR-2', 'PR-3']);
    await expect(table.getByTestId('requests.kind')).toHaveText([
      'Erase account',
      'Object',
      'Rectify',
    ]);
    await expect(table.getByTestId('requests.status')).toHaveText([
      'Open',
      'In progress',
      'Completed',
    ]);
    await expect(table.getByTestId('requests.due')).toHaveText([
      '12 days left',
      'Overdue by 3 days',
    ]);
    await expect(table.getByTestId('requests.closed')).toHaveText(/Closed/);
    await expect(table.getByTestId('requests.member')).toHaveAttribute(
      'href',
      `/members/${REQUEST_MEMBER}`,
    );
    await expect(table.getByTestId('requests.contact')).toHaveText('a***@e***.test');
  });

  test('the filters are in the URL and sent; overdue narrows to late open requests', async ({
    page,
  }) => {
    const console = await open(page);
    await page.getByTestId('requests.filter_overdue').check();
    await expect(page).toHaveURL(/request_overdue=true/);
    await expect(page.getByTestId('requests.ref')).toHaveText(['PR-2']);
    await page.getByTestId('requests.filter_kind').selectOption('object');
    await expect(page).toHaveURL(/request_kind=object/);
    await expect(page).toHaveURL(/request_overdue=true/);
    await page.getByTestId('requests.filter_overdue').uncheck();
    await page.getByTestId('requests.filter_status').selectOption('completed');
    await page.getByTestId('requests.filter_kind').selectOption('');
    await expect(page.getByTestId('requests.ref')).toHaveText(['PR-3']);
    await console.settled();
    expect(queries(console)).toContain('limit=25&kind=object&overdue=true');
    expect(queries(console).at(-1)).toBe('limit=25&status=completed');
  });

  test('a member filter is sent but never put in the URL', async ({ page }) => {
    const console = await open(page);
    await page.getByTestId('requests.member_filter').fill(REQUEST_MEMBER);
    await page.getByTestId('requests.find').click();
    await expect(page.getByTestId('requests.ref')).toHaveText(['PR-1']);
    expect(page.url()).not.toContain(REQUEST_MEMBER);
    await console.settled();
    expect(queries(console).at(-1)).toBe(`limit=25&user_id=${REQUEST_MEMBER}`);
  });

  for (const theme of ['light', 'dark'] as const) {
    test(`no axe violations at every width (${theme})`, async ({ page }) => {
      await page.addInitScript((value) => localStorage.setItem('mm-theme', value), theme);
      await open(page);
      await expect(page.getByTestId('requests.ref')).toHaveCount(3);
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 900 });
        expect(await violations(page)).toEqual([]);
      }
    });
  }
});
