import { expect, test, type Page } from '@playwright/test';
import { WIDTHS, violations } from './support/axe';
import { GOOD_CODE, fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { answerLegalHolds } from './support/legal-holds';
import {
  ERASABLE,
  ERASE_APPROVAL,
  ERASING_MEMBER,
  REFUSED,
  answerDeletions,
  answerEraseNow,
} from './support/privacy-deletions';
import { answerPrivacyReads } from './support/privacy-reads';
import { answerRbac } from './support/rbac';
import { mockSystem } from './support/shell';

// A36 `/members/privacy`, the Deletions tab (P-1418, TRX-1193; [ADM A36]): the register of
// account deletions, read only, each row's state from P-1417's helper (an executed deletion with
// storage objects still pending never reads "Deleted"), its hold state, and a status filter in
// the URL. Each tab shows only with its permission.

const REQUESTS = ['privacy.requests'];
const BOTH = ['privacy.requests', 'privacy.legal_holds'];
const ERASER = [...BOTH, 'users.erase'];
const ERASE = (id: string) => `POST /admin/v1/privacy/deletions/${id}/erase-now`;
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
  answerEraseNow(console);
  answerPrivacyReads(console);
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
    await expect(states(page)).toHaveText(['Cancelled', 'Failed', 'Scheduled']);
    await page.getByTestId('deletions.filter_status').selectOption('executed');
    await expect(page).toHaveURL(/tab=deletions/);
    await expect(page).toHaveURL(/deletion_status=executed/);
    await expect(states(page)).toHaveText(['Rows erased, files still to delete: 2', 'Deleted']);
    await console.settled();
    expect(queries(console)).toContain('limit=25&status=executed');
    expect(queries(console).at(-1)).not.toContain('cursor');
  });

  test('with privacy.requests only: Deletions, no holds tab, no hold read, no reference', async ({
    page,
  }) => {
    const console = await open(page, '/members/privacy?tab=deletions', { permissions: REQUESTS });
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
    await page.keyboard.press('Home');
    await expect(page.getByTestId('privacy.tab-requests')).toBeFocused();
    await expect(page).toHaveURL(/tab=requests/);
    await page.keyboard.press('ArrowRight');
    await expect(page.getByTestId('privacy.tab-exports')).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByTestId('privacy.tab-deletions')).toBeFocused();
    await expect(page).toHaveURL(/tab=deletions/);
    await expect(states(page)).toHaveCount(3);
    await page.keyboard.press('End');
    await expect(page.getByTestId('privacy.tab-holds')).toBeFocused();
    await expect(page).not.toHaveURL(/tab=/);
  });

  test('Erase now (P-1445) is not offered without users.erase', async ({ page }) => {
    // Without users.erase: no action column at all.
    await open(page);
    await expect(states(page)).toHaveCount(3);
    await expect(page.getByTestId('deletions.erase')).toHaveCount(0);
    await expect(page.getByRole('columnheader', { name: 'Actions' })).toHaveCount(0);
  });

  test('Erase now: rows that offer it, and a held row shows why it cannot', async ({ page }) => {
    await open(page, '/members/privacy?tab=deletions', { permissions: ERASER });
    const table = page.getByTestId('deletions.table');
    // Page 1: executed (held), executed, scheduled: only the scheduled row offers it.
    await expect(table.getByTestId('deletions.erase')).toHaveCount(1);
    await expect(table.getByTestId('deletions.erase_held')).toHaveCount(0);
    await page.getByRole('button', { name: /next/i }).click();
    // Page 2: cancelled, failed, scheduled under a hold.
    await expect(states(page)).toHaveText(['Cancelled', 'Failed', 'Scheduled']);
    await expect(table.getByTestId('deletions.erase')).toHaveCount(1);
    const held = table.getByTestId('deletions.erase_held');
    await expect(held).toContainText('A legal hold covers this member');
    await expect(held.getByRole('button', { name: 'Erase now' })).toBeDisabled();
  });

  test('Erase now: a reason first, then a confirm step that names the member and says it cannot be undone; step-up; one key', async ({
    page,
  }) => {
    const console = await open(page, '/members/privacy?tab=deletions', { permissions: ERASER });
    await page.getByTestId('deletions.table').getByTestId('deletions.erase').click();
    const dialog = page.getByTestId('erase.dialog');
    await dialog.getByTestId('erase.continue').click();
    await expect(dialog).toContainText('Give a reason of 5 to 2,000 characters.');
    await expect(dialog.getByTestId('erase.send')).toHaveCount(0);
    await dialog.getByTestId('erase.reason').fill('  Duplicate fraud account, confirmed  ');
    await dialog.getByTestId('erase.continue').click();
    await expect(dialog.getByRole('heading')).toContainText(`Erase member …${ERASABLE.slice(-4)}?`);
    await expect(dialog.getByTestId('erase.member')).toContainText(ERASABLE);
    await expect(dialog.getByTestId('erase.member').getByRole('link')).toHaveAttribute(
      'href',
      `/members/${ERASABLE}`,
    );
    await expect(dialog.getByTestId('erase.irreversible')).toContainText("Erasing can't be undone");
    await dialog.getByTestId('erase.send').click();
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId('rbac.sent')).toContainText(ERASE_APPROVAL.slice(-4));
    await console.settled();
    expect(console.sent(ERASE(ERASABLE))).toEqual([
      { reason: 'Duplicate fraud account, confirmed' },
      { reason: 'Duplicate fraud account, confirmed' },
    ]);
    const keys = console.keys(ERASE(ERASABLE));
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys[1]).toBe(keys[0]);
  });

  test('Erase now refused with 409 says why and stays open; Back keeps the reason', async ({
    page,
  }) => {
    const console = await open(page, '/members/privacy?tab=deletions', { permissions: ERASER });
    await page.getByRole('button', { name: /next/i }).click();
    await page.getByTestId('deletions.table').getByTestId('deletions.erase').click();
    const dialog = page.getByTestId('erase.dialog');
    await dialog.getByTestId('erase.reason').fill('Retry a failed erasure');
    await dialog.getByTestId('erase.continue').click();
    await expect(dialog.getByTestId('erase.member')).toContainText(REFUSED);
    await dialog.getByTestId('erase.send').click();
    await expect(dialog.getByTestId('erase.refused')).toContainText(
      "This member can't be erased now",
    );
    await dialog.getByTestId('erase.back').click();
    await expect(dialog.getByTestId('erase.reason')).toHaveValue('Retry a failed erasure');
    await console.settled();
    expect(console.sent(ERASE(REFUSED))).toHaveLength(1);
  });

  test('no axe violations on the Erase now steps', async ({ page }) => {
    await open(page, '/members/privacy?tab=deletions', { permissions: ERASER });
    await page.getByTestId('deletions.table').getByTestId('deletions.erase').click();
    const dialog = page.getByTestId('erase.dialog');
    expect(await violations(page)).toEqual([]);
    await dialog.getByTestId('erase.reason').fill('Duplicate fraud account');
    await dialog.getByTestId('erase.continue').click();
    await expect(dialog.getByTestId('erase.irreversible')).toBeVisible();
    expect(await violations(page)).toEqual([]);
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
