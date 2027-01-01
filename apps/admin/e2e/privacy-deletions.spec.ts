import { expect, test, type Page } from '@playwright/test';
import { WIDTHS, violations } from './support/axe';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { answerLegalHolds } from './support/legal-holds';
import { ERASING_MEMBER, answerDeletions } from './support/privacy-deletions';
import { answerRbac } from './support/rbac';
import { mockSystem } from './support/shell';

// A36 `/members/privacy`, the Deletions tab (P-1418, TRX-1193; [ADM A36]): the register of
// account deletions, read only, each row's state from P-1417's helper (an executed deletion with
// storage objects still pending never reads "Deleted"), its hold state, and a status filter in
// the URL. Each tab shows only with its permission.

const REQUESTS = ['privacy.requests'];
const BOTH = ['privacy.requests', 'privacy.legal_holds'];
const LIST = 'GET /admin/v1/privacy/deletions';
const HOLDS = 'GET /admin/v1/privacy/legal-holds';

const open = async (
  page: Page,
  path = '/members/privacy?tab=deletions',
  initial: Partial<Omit<FakeState, 'calls'>> = {},
) => {
  await page.clock.install({ time: new Date('2026-12-31T12:00:00Z') });
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: BOTH, ...initial });
  answerRbac(console);
  answerLegalHolds(console);
  answerDeletions(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};

const states = (page: Page) => page.getByTestId('deletions.table').getByTestId('deletions.state');
const queries = (console: Awaited<ReturnType<typeof open>>) =>
  console.state.calls
    .filter((call) => call.path === '/admin/v1/privacy/deletions')
    .map((call) => call.query);

test.describe('A36 deletions (P-1418)', () => {
  test('the register: each state in words, erasing never read as deleted, the hold with its reference', async ({
    page,
  }) => {
    await open(page);
    await expect(page.getByTestId('privacy.tab-deletions')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(states(page)).toHaveText([
      'Rows erased, files still to delete: 2',
      'Deleted',
      'Scheduled',
    ]);
    await expect(states(page).first()).toHaveAttribute('data-state', 'erasing');
    const table = page.getByTestId('deletions.table');
    await expect(table.getByTestId('deletions.hold')).toHaveCount(1);
    await expect(table.getByTestId('deletions.hold_ref')).toHaveText('LH-007');
    await expect(table.getByTestId('deletions.member').first()).toHaveAttribute(
      'href',
      `/members/${ERASING_MEMBER}`,
    );
  });

  test('pages on, and the status filter is in the URL and sent', async ({ page }) => {
    const console = await open(page);
    await page.getByRole('button', { name: /next/i }).click();
    await expect(states(page)).toHaveText(['Cancelled', 'Failed']);
    await page.getByTestId('deletions.filter_status').selectOption('executed');
    await expect(page).toHaveURL(/tab=deletions/);
    await expect(page).toHaveURL(/deletion_status=executed/);
    await expect(states(page)).toHaveText(['Rows erased, files still to delete: 2', 'Deleted']);
    await console.settled();
    expect(queries(console)).toContain('limit=25&status=executed');
    expect(queries(console).at(-1)).not.toContain('cursor');
  });

  test('with privacy.requests only: Deletions opens by default, no holds tab, no hold read, no reference', async ({
    page,
  }) => {
    const console = await open(page, '/members/privacy', { permissions: REQUESTS });
    await expect(page.getByTestId('privacy.tab-holds')).toHaveCount(0);
    await expect(page.getByTestId('privacy.tab-deletions')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(states(page)).toHaveCount(3);
    await expect(page.getByTestId('deletions.hold')).toHaveCount(1);
    await expect(page.getByTestId('deletions.hold_ref')).toHaveCount(0);
    await console.settled();
    expect(console.sent(HOLDS)).toEqual([]);
  });

  test('with privacy.legal_holds only, a link to Deletions names the permission and reads nothing', async ({
    page,
  }) => {
    const console = await open(page, '/members/privacy?tab=deletions', {
      permissions: ['privacy.legal_holds'],
    });
    await expect(page.getByTestId('privacy.tab_no_access')).toContainText('privacy.requests');
    await expect(page.getByTestId('privacy.tab-deletions')).toHaveCount(0);
    await console.settled();
    expect(console.sent(LIST)).toEqual([]);
  });

  test('the tabs move with the arrow keys; Legal holds is the default and leaves the URL', async ({
    page,
  }) => {
    await open(page, '/members/privacy');
    await expect(page.getByTestId('privacy.tab-holds')).toHaveAttribute('aria-selected', 'true');
    await page.getByTestId('privacy.tab-holds').focus();
    await page.keyboard.press('ArrowLeft');
    await expect(page.getByTestId('privacy.tab-deletions')).toBeFocused();
    await expect(page).toHaveURL(/tab=deletions/);
    await expect(states(page)).toHaveCount(3);
    await page.keyboard.press('End');
    await expect(page.getByTestId('privacy.tab-holds')).toBeFocused();
    await expect(page).not.toHaveURL(/tab=/);
  });

  for (const theme of ['light', 'dark'] as const) {
    test(`no axe violations at every width (${theme})`, async ({ page }) => {
      await page.addInitScript((value) => localStorage.setItem('mm-theme', value), theme);
      await open(page);
      await expect(states(page)).toHaveCount(3);
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 900 });
        expect(await violations(page)).toEqual([]);
      }
    });
  }
});
