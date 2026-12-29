import { expect, test, type Page } from '@playwright/test';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { mockSystem } from './support/shell';
import { PUBLISHED_EN, STAFF_DRAFT, STAFF_LIVE, answerSupportHelp } from './support/support-help';

// P-1201 (TRX-975; TRX-108; UIU-035; coordinator, 28 Dec 2026, rulings 1 and 2): the top bar's
// Help link, for every signed-in admin, opens the staff help: the live staff articles only, read
// only. The keyboard button beside it is "Keyboard shortcuts".

/** An admin who holds no help permission at all. */
const NO_HELP = ['users.read'];

const open = async (
  page: Page,
  path = '/overview',
  initial: Partial<Omit<FakeState, 'calls'>> = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: NO_HELP, ...initial });
  answerSupportHelp(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};

const titles = (page: Page) =>
  page.getByTestId('staff_help.table').getByTestId('staff_help.row_title');

test.describe('staff help (P-1201, UIU-035)', () => {
  test('the top bar: Help opens the staff help; the keyboard button is Keyboard shortcuts', async ({
    page,
  }) => {
    await open(page, '/account/preferences');
    await expect(page.getByTestId('shell.shortcuts.open')).toHaveAccessibleName(
      'Keyboard shortcuts',
    );
    const help = page.getByTestId('shell.help');
    await expect(help).toHaveAccessibleName('Help');
    await help.click();
    await expect(page).toHaveURL(/\/staff-help$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Staff help');
  });

  test('the list: live staff articles only, for an admin with no help permission', async ({
    page,
  }) => {
    const console = await open(page, '/staff-help');
    await expect(titles(page)).toHaveText(['Refund runbook']);
    // Never a staff draft or a member article, and A27's list is not read.
    await expect(page.getByText('Chargeback runbook')).toHaveCount(0);
    await expect(page.getByText('Get verified')).toHaveCount(0);
    expect(console.sent('GET /admin/v1/help/articles')).toEqual([]);
    await page.getByRole('link', { name: 'Read Refund runbook' }).click();
    await expect(page).toHaveURL(new RegExp(`/staff-help/${STAFF_LIVE}$`));
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Refund runbook');
    await expect(page.getByTestId('staff_help.summary')).toHaveText('How agents refund a payment');
    await expect(page.getByTestId('staff_help.steps').getByRole('listitem')).toHaveText([
      'Open the member',
      'Choose Refund',
    ]);
    await expect(page.getByTestId('staff_help.body')).toContainText(
      'Refunds over 50,000 need a second agent.',
    );
    // No editing here.
    await expect(page.getByTestId('help.editor')).toHaveCount(0);
  });

  test('a staff draft, a member article or a bad id is not found', async ({ page }) => {
    for (const id of [STAFF_DRAFT, PUBLISHED_EN, 'not-an-id']) {
      await open(page, `/staff-help/${id}`);
      await expect(page.getByTestId('staff_help.not_found')).toHaveText(
        'This article is not published as staff help.',
      );
    }
  });

  test('with no live staff article the page says so', async ({ page }) => {
    await mockSystem(page);
    const console = await fakeConsoleApi(page, { permissions: NO_HELP });
    console.answer('GET /admin/v1/help/staff-articles', () => ({
      status: 200,
      json: { items: [] },
    }));
    await page.goto('/staff-help');
    await expect(page.getByTestId('staff_help.empty')).toHaveText(
      'No staff help is published yet.',
    );
  });

  test('the command palette opens the staff help', async ({ page }) => {
    await open(page, '/account/preferences');
    await page.getByTestId('shell.palette.open').click();
    await page.keyboard.type('Staff help');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/staff-help$/);
  });
});
