import { expect, test, type Page } from '@playwright/test';
import { answerApprovals } from './support/approvals';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { answerRbac } from './support/rbac';
import { mockSystem } from './support/shell';
import {
  NEW_MACRO,
  OLD_MACRO,
  REFUND_MACRO,
  WELCOME_MACRO,
  answerSupportMacros,
} from './support/support-macros';

// Admin spec A27 `/support/macros` (MOD-14-ADM, P-0742; MOD-14-API-04; TRX-519).

const open = async (
  page: Page,
  path = '/support/macros',
  initial: Partial<Omit<FakeState, 'calls'>> = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, {
    permissions: ['macros.manage', 'support.tickets'],
    ...initial,
  });
  answerRbac(console);
  answerApprovals(console);
  const macros = answerSupportMacros(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return { console, ...macros };
};

const names = (page: Page) => page.getByTestId('macros.table').getByTestId('macros.row_name');
const editRow = (page: Page, name: string) =>
  page.getByRole('button', { name: `Edit ${name}` }).click();

test.describe('support macros (A27, P-0742)', () => {
  test('the list: by name, all or by state in the URL', async ({ page }) => {
    await open(page);
    await expect(names(page)).toHaveText(['Old holiday hours', 'Refund on the way', 'Welcome']);
    await page.getByTestId('macros.filter').selectOption('true');
    await expect(page).toHaveURL(/active=true/);
    await expect(names(page)).toHaveText(['Refund on the way', 'Welcome']);
    await page.getByTestId('macros.filter').selectOption('false');
    await expect(names(page)).toHaveText(['Old holiday hours']);
    await expect(page.getByTestId('macros.table')).toContainText('Inactive');
  });

  test('without macros.manage: no list, no new button, no request', async ({ page }) => {
    const { console } = await open(page, '/support/macros', { permissions: ['support.tickets'] });
    // The shell refuses the route by its nav permission before the page asks for anything.
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("You can't open this page");
    await expect(page.getByTestId('macros.new')).toHaveCount(0);
    expect(console.sent('GET /admin/v1/support/macros')).toEqual([]);
  });

  test('a new macro: en required, a reason, an Idempotency-Key; it opens after', async ({
    page,
  }) => {
    const { console } = await open(page);
    await page.getByTestId('macros.new').click();
    await expect(page).toHaveURL(/edit=new/);
    await page.getByTestId('macros.save').click();
    const editor = page.getByTestId('macros.editor');
    await expect(editor).toContainText('Enter a name of 2 to 80 characters.');
    await expect(editor).toContainText('Enter the English text.');
    await expect(editor).toContainText('Enter a reason of at least 5 characters.');
    expect(console.sent('POST /admin/v1/support/macros')).toEqual([]);

    await page.getByTestId('macros.name').fill('Password reset');
    await page.getByTestId('macros.topic').fill('account');
    await page.getByTestId('macros.text_en').fill('Hi {nickname}, tap Forgot password to reset.');
    await page.getByTestId('macros.text_pcm').fill('   ');
    await page.getByTestId('macros.reason').fill('Common question this week');
    await page.getByTestId('macros.save').click();
    await expect(page.getByText('Macro created.')).toBeVisible();
    expect(console.sent('POST /admin/v1/support/macros')).toEqual([
      {
        name: 'Password reset',
        body: { en: 'Hi {nickname}, tap Forgot password to reset.' },
        topic_key: 'account',
        is_active: true,
        reason: 'Common question this week',
      },
    ]);
    expect(console.keys('POST /admin/v1/support/macros')[0]).toMatch(/.+/);
    await expect(page).toHaveURL(new RegExp(`edit=${NEW_MACRO}`));
    await expect(names(page)).toContainText(['Password reset']);
  });

  test('a name in use (409) and a placeholder other than {nickname} (422) show on their fields', async ({
    page,
  }) => {
    await open(page, '/support/macros?edit=new');
    await page.getByTestId('macros.name').fill('Welcome');
    await page.getByTestId('macros.text_en').fill('Hi {nickname}');
    await page.getByTestId('macros.reason').fill('Trying a duplicate');
    await page.getByTestId('macros.save').click();
    await expect(page.getByText('Another macro already has this name.')).toBeVisible();

    await page.getByTestId('macros.name').fill('Greeting');
    await page.getByTestId('macros.text_fr').fill('Bonjour {first_name}');
    await page.getByTestId('macros.save').click();
    await expect(
      page.getByText('Only {nickname} can be used here. Remove any other placeholder.'),
    ).toBeVisible();
    await expect(page.getByTestId('macros.text_fr')).toHaveAttribute('aria-invalid', 'true');
  });

  test('a change sends only what changed, with If-Match from updated_at to the microsecond', async ({
    page,
  }) => {
    const { console, macros } = await open(page);
    await editRow(page, 'Refund on the way');
    await expect(page).toHaveURL(new RegExp(`edit=${REFUND_MACRO}`));
    await expect(page.getByTestId('macros.text_fr')).toHaveValue(
      'Bonjour {nickname}, votre remboursement est en route.',
    );
    await expect(page.getByTestId('macros.save')).toBeDisabled();
    await expect(page.getByTestId('macros.unchanged')).toBeVisible();

    await page.getByTestId('macros.active').uncheck();
    await page.getByTestId('macros.reason').fill('Refunds paused this week');
    await page.getByTestId('macros.save').click();
    await expect(page.getByText('Macro saved.')).toBeVisible();
    const operation = `PATCH /admin/v1/support/macros/${REFUND_MACRO}`;
    expect(console.sent(operation)).toEqual([
      { is_active: false, reason: 'Refunds paused this week' },
    ]);
    // The edit carries an Idempotency-Key as well as If-Match (P-0994).
    expect(console.keys(operation)[0]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    // The fake API answers 412 unless If-Match is the version it holds for that updated_at.
    expect(macros.find((macro) => macro.id === REFUND_MACRO)?.is_active).toBe(false);
  });

  test('changed elsewhere meanwhile: 412, then "Load the latest" shows it', async ({ page }) => {
    const { console, changeElsewhere } = await open(page, `/support/macros?edit=${WELCOME_MACRO}`);
    changeElsewhere(WELCOME_MACRO);
    await page.getByTestId('macros.text_en').fill('Welcome, {nickname}!');
    await page.getByTestId('macros.reason').fill('Friendlier wording');
    await page.getByTestId('macros.save').click();
    await expect(page.getByTestId('macros.stale')).toBeVisible();
    expect(console.sent(`PATCH /admin/v1/support/macros/${WELCOME_MACRO}`)).toHaveLength(1);
    await page.getByRole('button', { name: 'Load the latest' }).click();
    await expect(page.getByTestId('macros.text_en')).toHaveValue(
      'Welcome to 1Minitman, {nickname}. (edited elsewhere)',
    );
    await expect(page.getByTestId('macros.stale')).toHaveCount(0);
  });

  test('delete: a reason first, confirmed, with the reason and a key', async ({ page }) => {
    const { console } = await open(page, `/support/macros?edit=${OLD_MACRO}`);
    await page.getByTestId('macros.delete').click();
    await expect(page.getByText('Enter a reason of at least 5 characters.')).toBeVisible();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);

    await page.getByTestId('macros.reason').fill('Holidays are over');
    await page.getByTestId('macros.delete').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete macro' }).click();
    await expect(page.getByText('Macro deleted.')).toBeVisible();
    const operation = `DELETE /admin/v1/support/macros/${OLD_MACRO}`;
    expect(console.sent(operation)).toEqual([{ reason: 'Holidays are over' }]);
    expect(console.keys(operation)[0]).toMatch(/.+/);
    await expect(names(page)).toHaveText(['Refund on the way', 'Welcome']);
    await expect(page.getByTestId('macros.editor')).toHaveCount(0);
  });

  test('a macro that is gone says so', async ({ page }) => {
    await open(page, '/support/macros?edit=0191a2b3-c4d5-7e6f-8a9b-6d0000000099');
    await expect(page.getByTestId('macros.missing')).toContainText('no longer exists');
  });

  test('the nav shows Macros to holders of macros.manage', async ({ page }) => {
    await open(page);
    await expect(page.getByRole('link', { name: 'Macros' })).toBeVisible();
  });
});
