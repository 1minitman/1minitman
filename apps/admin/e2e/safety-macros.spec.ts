import { expect, test, type Page } from '@playwright/test';
import { answerApprovals } from './support/approvals';
import { fakeConsoleApi, problem, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { answerRbac } from './support/rbac';
import {
  FIRST_MACRO,
  NEW_SAFETY_MACRO,
  OFF_MACRO,
  USED_MACRO,
  answerSafetyMacros,
} from './support/safety-macros';
import { mockSystem } from './support/shell';

// `/safety/macros` (MOD-09-ADM, P-0790; MOD-09-API-09c; TRX-565): the safety macros the decide
// panel offers. The decision and reason come from P-0807's list, open to macros.manage (P-0819).

const MANAGER = ['macros.manage', 'cases.read'];

const open = async (
  page: Page,
  path = '/safety/macros',
  initial: Partial<Omit<FakeState, 'calls'>> = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: MANAGER, ...initial });
  answerRbac(console);
  answerApprovals(console);
  const macros = answerSafetyMacros(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return { console, ...macros };
};

const names = (page: Page) =>
  page.getByTestId('safety_macros.table').getByTestId('safety_macros.row_name');
const editRow = (page: Page, name: string) =>
  page.getByRole('button', { name: `Edit ${name}` }).click();
const options = (page: Page, testId: string) =>
  page
    .getByTestId(testId)
    .locator('option')
    .evaluateAll((items) => items.map((item) => (item as HTMLOptionElement).value).filter(Boolean));

test.describe('safety macros (P-0790)', () => {
  test('the list: by name, all or by state in the URL; the nav item is under Trust & Safety', async ({
    page,
  }) => {
    await open(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Safety macros');
    await expect(names(page)).toHaveText([
      'Harassment, first suspension',
      'Old warning',
      'Under-18 ban',
    ]);
    await page.getByTestId('safety_macros.filter').selectOption('false');
    await expect(page).toHaveURL(/active=false/);
    await expect(names(page)).toHaveText(['Old warning']);
    await expect(page.getByRole('link', { name: 'Safety macros' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  test('without macros.manage: no list, no new button, no request', async ({ page }) => {
    const { console } = await open(page, '/safety/macros', { permissions: ['cases.read'] });
    // The shell refuses the route by its nav permission before the page asks for anything.
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("You can't open this page");
    await expect(page.getByTestId('safety_macros.new')).toHaveCount(0);
    expect(console.sent('GET /admin/v1/macros')).toEqual([]);
  });

  test('a new macro: only reasons that allow the decision; length and scopes; a reason and a key', async ({
    page,
  }) => {
    const { console } = await open(page);
    await page.getByTestId('safety_macros.new').click();
    await expect(page).toHaveURL(/edit=new/);
    // Nothing filled: each missing field says so, and nothing is sent.
    await page.getByTestId('safety_macros.save').click();
    await expect(page.getByTestId('safety_macros.editor')).toContainText('Name: write 2 to 80');
    await expect(page.getByTestId('safety_macros.editor')).toContainText('Choose a decision.');
    expect(console.sent('POST /admin/v1/macros')).toEqual([]);

    await page.getByTestId('safety_macros.name').fill('Spam, restrict');
    await page.getByTestId('safety_macros.kind-report').check();
    await page.getByTestId('safety_macros.decision').selectOption('restrict');
    // Rule 15: a minor reason is never a restriction, so it is not offered.
    expect(await options(page, 'safety_macros.reason_code')).toEqual(['harassment']);
    await page.getByTestId('safety_macros.reason_code').selectOption('harassment');
    await page.getByTestId('safety_macros.duration').fill('24');
    await page.getByTestId('safety_macros.scope-spotlight').check();
    await page.getByTestId('safety_macros.scope-discovery').check();
    await page.getByTestId('safety_macros.note_template').fill('Spam reported as {public_ref}');
    await page.getByTestId('safety_macros.reason').fill('A standard response for spam');
    await page.getByTestId('safety_macros.save').click();
    await expect(page.getByText('Macro created.')).toBeVisible();
    expect(console.sent('POST /admin/v1/macros')).toEqual([
      {
        name: 'Spam, restrict',
        case_kinds: ['report'],
        decision: 'restrict',
        reason_code: 'harassment',
        duration_hours: 24,
        restriction_scope: ['discovery', 'spotlight'],
        note_template: 'Spam reported as {public_ref}',
        is_active: true,
        reason: 'A standard response for spam',
      },
    ]);
    expect(console.keys('POST /admin/v1/macros')[0]).toMatch(/.+/);
    await expect(page).toHaveURL(new RegExp(`edit=${NEW_SAFETY_MACRO}`));
  });

  test('a name in use is 409 and says so on the name', async ({ page }) => {
    await open(page, '/safety/macros?edit=new');
    await page.getByTestId('safety_macros.name').fill('Old warning');
    await page.getByTestId('safety_macros.decision').selectOption('dismiss');
    await page.getByTestId('safety_macros.reason_code').selectOption('harassment');
    await page.getByTestId('safety_macros.reason').fill('Trying a duplicate');
    await page.getByTestId('safety_macros.save').click();
    await expect(page.getByTestId('safety_macros.editor')).toContainText(
      'Another macro has this name.',
    );
  });

  test('a change sends only what changed, with If-Match as the API gave updated_at, and a key', async ({
    page,
  }) => {
    const { console, macros } = await open(page);
    await editRow(page, 'Harassment, first suspension');
    await expect(page.getByTestId('safety_macros.duration')).toHaveValue('72');
    await expect(page.getByTestId('safety_macros.save')).toBeDisabled();
    await page.getByTestId('safety_macros.duration').fill('');
    await page.getByTestId('safety_macros.reason').fill('No end date for this one');
    await page.getByTestId('safety_macros.save').click();
    await expect(page.getByText('Macro saved.')).toBeVisible();
    const operation = `PATCH /admin/v1/macros/${FIRST_MACRO}`;
    expect(console.sent(operation)).toEqual([
      { duration_hours: null, reason: 'No end date for this one' },
    ]);
    expect(console.keys(operation)[0]).toMatch(/.+/);
    // The fake answers 412 unless If-Match is "<updated_at>" exactly.
    expect(macros.find((macro) => macro.id === FIRST_MACRO)?.duration_hours).toBeNull();
  });

  test('P-1021: X8 (f) a create refused by the API says so under the field, the form kept', async ({
    page,
  }) => {
    const { console } = await open(page, '/safety/macros?edit=new');
    console.answer('POST /admin/v1/macros', () =>
      problem(422, 'validation', {
        errors: [{ path: 'name', code: 'contact_details', message: 'English' }],
      }),
    );
    await page.getByTestId('safety_macros.name').fill('Call 0803 555 0100');
    await page.getByTestId('safety_macros.decision').selectOption('dismiss');
    await page.getByTestId('safety_macros.reason_code').selectOption('harassment');
    await page.getByTestId('safety_macros.reason').fill('A macro for the queue');
    await page.getByTestId('safety_macros.save').click();
    await expect(page.getByTestId('safety_macros.name')).toHaveAccessibleDescription(
      /Remove contact details from Name\./,
    );
    await expect(page.getByTestId('safety_macros.name')).toHaveValue('Call 0803 555 0100');
    await expect(page.getByTestId('safety_macros.reason')).toHaveValue('A macro for the queue');
  });

  test('P-1021: X8 (f) a change refused by the API says so under the field, the form kept', async ({
    page,
  }) => {
    const { console } = await open(page, `/safety/macros?edit=${FIRST_MACRO}`);
    console.answer(`PATCH /admin/v1/macros/${FIRST_MACRO}`, () =>
      problem(422, 'validation', {
        errors: [{ path: 'duration_hours', code: 'invalid_format', message: 'English' }],
      }),
    );
    await page.getByTestId('safety_macros.duration').fill('48');
    await page.getByTestId('safety_macros.reason').fill('Shorter suspension');
    await page.getByTestId('safety_macros.save').click();
    await expect(page.getByTestId('safety_macros.duration')).toHaveAccessibleDescription(
      /Check Length in hours: it isn.t in the right format\./,
    );
    await expect(page.getByTestId('safety_macros.duration')).toHaveValue('48');
    await expect(page.getByTestId('safety_macros.reason')).toHaveValue('Shorter suspension');
  });

  test('changed elsewhere meanwhile: 412, then "Load the latest" shows it', async ({ page }) => {
    const { console, changeElsewhere } = await open(page, `/safety/macros?edit=${FIRST_MACRO}`);
    changeElsewhere(FIRST_MACRO);
    await page.getByTestId('safety_macros.duration').fill('48');
    await page.getByTestId('safety_macros.reason').fill('Shorter suspension');
    await page.getByTestId('safety_macros.save').click();
    await expect(page.getByTestId('safety_macros.stale')).toBeVisible();
    expect(console.sent(`PATCH /admin/v1/macros/${FIRST_MACRO}`)).toHaveLength(1);
    await page.getByRole('button', { name: 'Load the latest' }).click();
    await expect(page.getByTestId('safety_macros.note_template')).toHaveValue('Changed elsewhere');
    await expect(page.getByTestId('safety_macros.stale')).toHaveCount(0);
  });

  test('delete: a reason first, confirmed; a macro a decision used is kept, inactive', async ({
    page,
  }) => {
    const { console } = await open(page, `/safety/macros?edit=${USED_MACRO}`);
    await page.getByTestId('safety_macros.delete').click();
    await expect(page.getByTestId('safety_macros.editor')).toContainText('Reason: write 5');
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await page.getByTestId('safety_macros.reason').fill('No longer our approach');
    await page.getByTestId('safety_macros.delete').click();
    await expect(page.getByRole('alertdialog')).toContainText('kept for the record');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete macro' }).click();
    await expect(page.getByText('Macro deleted, or made inactive', { exact: false })).toBeVisible();
    const operation = `DELETE /admin/v1/macros/${USED_MACRO}`;
    expect(console.sent(operation)).toEqual([{ reason: 'No longer our approach' }]);
    expect(console.keys(operation)[0]).toMatch(/.+/);
    // Kept and inactive: still listed, now Inactive.
    const row = page.getByRole('row').filter({ hasText: 'Under-18 ban' });
    await expect(row).toContainText('Inactive');
    await expect(page.getByTestId('safety_macros.editor')).toHaveCount(0);
  });

  test('an unused macro deleted is gone; one that is gone says so', async ({ page }) => {
    await open(page, `/safety/macros?edit=${OFF_MACRO}`);
    await page.getByTestId('safety_macros.reason').fill('Not used any more');
    await page.getByTestId('safety_macros.delete').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete macro' }).click();
    await expect(names(page)).toHaveText(['Harassment, first suspension', 'Under-18 ban']);
    await page.goto(`/safety/macros?edit=${OFF_MACRO}`);
    await expect(page.getByTestId('safety_macros.missing')).toContainText('no longer exists');
  });
});
