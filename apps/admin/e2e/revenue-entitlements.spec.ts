import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import { GOOD_CODE, fakeConsoleApi, problem, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { WAITING_APPROVAL, answerPlans } from './support/plans';
import { mockSystem } from './support/shell';

// Admin spec A21 "Entitlements" (MOD-10-ADM-03, P-1209): the matrix of keys × the five member
// roles, typed values in words (Yes/No, a number, Unlimited), the version; the daily cap and
// Spotlight cells read-only (GAP-MOD10-92). A plans.manage holder edits cells and sends the
// changed ones, never a read-only key, in one request a second holder approves, with a reason
// and an Idempotency-Key, behind "Confirm it's you".

const READ = ['billing.read'];
const MANAGE = [...READ, 'plans.manage'];
const PUT = 'PUT /admin/v1/entitlements/matrix';

const open = async (page: Page, initial: Partial<Omit<FakeState, 'calls'>> = {}) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: MANAGE, ...initial });
  answerPlans(console);
  await page.goto('/revenue/entitlements');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Entitlements');
  await fontsReady(page);
  return console;
};

const row = (page: Page, key: string) =>
  page.locator(`[data-testid="entitlements.row"][data-key="${key}"]`);
const cells = (page: Page, key: string) => row(page, key).getByTestId('entitlements.cell');

test.describe('A21 entitlement matrix (P-1209)', () => {
  test('the grid: typed values in words, the version, read-only cells marked', async ({ page }) => {
    await open(page);
    await expect(page.getByTestId('plans.tabs').getByRole('link')).toHaveText([
      'Plans',
      'Prices',
      'Entitlements',
      'Trials',
    ]);
    await expect(
      page.getByTestId('plans.tabs').getByRole('link', { name: 'Entitlements' }),
    ).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('entitlements.version')).toHaveText('Matrix version 7');
    await expect(page.getByRole('columnheader')).toHaveText([
      'Entitlement',
      'Basic',
      'Pending review',
      'Active',
      'Classic',
      'Super',
    ]);
    await expect(cells(page, 'chat.read_receipts')).toHaveText(['No', 'No', 'No', 'No', 'Yes']);
    await expect(cells(page, 'chat.open_conversations')).toHaveText([
      '0',
      '0',
      '0',
      '20',
      'Unlimited',
    ]);
    await expect(cells(page, 'media.photos_max')).toHaveText(['1', '3', '3', '6', '20']);
    await expect(page.getByTestId('entitlements.read_only')).toHaveCount(3);
    await expect(row(page, 'discovery.specs_per_day')).toContainText('Read only');
    expect(await violations(page)).toEqual([]);
  });

  test('billing.read only: no Edit', async ({ page }) => {
    await open(page, { permissions: READ });
    await expect(cells(page, 'media.photos_max')).toHaveCount(5);
    await expect(page.getByTestId('entitlements.edit')).toHaveCount(0);
  });

  test('edits a few cells: read-only ones locked, a summary, one request sent for approval', async ({
    page,
  }) => {
    const console = await open(page);
    await page.getByTestId('entitlements.edit').click();
    await expect(page.getByTestId('entitlements.editing')).toHaveText(
      'No change yet. Change a cell to send it.',
    );
    // Nothing to send yet: Send is off and says why (its description is the editing line).
    const send = page.getByTestId('entitlements.send');
    await expect(send).toHaveAttribute('aria-disabled', 'true');
    await expect(send).toHaveAccessibleDescription('No change yet. Change a cell to send it.');
    // Read-only cells stay as text.
    await expect(
      row(page, 'discovery.specs_per_day').getByTestId('entitlements.input'),
    ).toHaveCount(0);
    await expect(row(page, 'spotlight.priority').getByTestId('entitlements.input')).toHaveCount(0);

    await page.getByRole('checkbox', { name: 'Read receipts for Classic' }).check();
    await page.getByRole('textbox', { name: 'Photos at most for Basic' }).fill('2.5');
    await expect(page.getByTestId('entitlements.editing')).toHaveText(
      '1 cell needs a whole number from 0 before you can send.',
    );
    await expect(row(page, 'media.photos_max')).toContainText('Enter a whole number from 0.');
    await expect(send).toHaveAttribute('aria-disabled', 'true');
    await page.getByRole('textbox', { name: 'Photos at most for Basic' }).fill('2');
    await page.getByRole('checkbox', { name: 'Unlimited: Open chats for Classic' }).check();
    await expect(page.getByTestId('entitlements.editing')).toHaveText('3 changes to send.');
    expect(await violations(page)).toEqual([]);

    await page.getByTestId('entitlements.send').click();
    const dialog = page.getByTestId('entitlements.dialog');
    await expect(dialog).toContainText('Send 3 changes for approval?');
    await expect(dialog).toContainText(
      'Another admin who can manage plans must approve this before anything changes.',
    );
    await expect(dialog.getByTestId('entitlements.summary').locator('tbody tr')).toHaveText([
      'chat.read_receiptsClassicNo → Yes',
      'chat.open_conversationsClassic20 → Unlimited',
      'media.photos_maxBasic1 → 2',
    ]);
    // A reason is needed first.
    await dialog.getByTestId('entitlements.confirm').click();
    await expect(page.getByTestId('rbac.error-summary')).toBeVisible();
    expect(console.sent(PUT)).toEqual([]);
    await dialog.getByTestId('rbac.reason').fill('Owner opened chats for Classic');
    expect(await violations(page)).toEqual([]);
    await dialog.getByTestId('entitlements.confirm').click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    expect(console.sent(PUT)).toEqual([
      {
        changes: [
          { role: 'CLASSIC', key: 'chat.read_receipts', value: true },
          { role: 'CLASSIC', key: 'chat.open_conversations', value: null },
          { role: 'BASIC', key: 'media.photos_max', value: 2 },
        ],
        reason: 'Owner opened chats for Classic',
      },
    ]);
    expect(console.keys(PUT)[0]).toBeTruthy();
    // The edit ends; the grid shows the matrix as read until the request is approved.
    await expect(page.getByTestId('entitlements.edit')).toBeVisible();
  });

  test('asks "Confirm it\'s you" when the API wants a fresh check; the same key goes again', async ({
    page,
  }) => {
    const console = await open(page);
    console.state.recentlyVerified = false;
    await page.getByTestId('entitlements.edit').click();
    await page.getByRole('textbox', { name: 'Photos at most for Super' }).fill('25');
    await page.getByTestId('entitlements.send').click();
    await page.getByTestId('rbac.reason').fill('Owner raised the photo cap');
    await page.getByTestId('entitlements.confirm').click();
    await expect(page.getByTestId('step-up')).toContainText(
      'Needed to ask to change the entitlement matrix.',
    );
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    const keys = console.keys(PUT);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect(console.sent(PUT)[1]).toEqual({
      changes: [{ role: 'SUPER', key: 'media.photos_max', value: 25 }],
      reason: 'Owner raised the photo cap',
    });
  });

  test('a 422 naming read-only keys says which', async ({ page }) => {
    const console = await open(page);
    console.answer(PUT, () =>
      problem(422, 'validation', {
        read_only_keys: ['discovery.specs_per_day', 'spotlight.turns_per_week'],
      }),
    );
    await page.getByTestId('entitlements.edit').click();
    await page.getByRole('textbox', { name: 'Photos at most for Super' }).fill('25');
    await page.getByTestId('entitlements.send').click();
    await page.getByTestId('rbac.reason').fill('Owner raised the photo cap');
    await page.getByTestId('entitlements.confirm').click();
    await expect(page.getByTestId('entitlements.refusal')).toHaveText(
      'These cells are read-only here and were not sent: discovery.specs_per_day, spotlight.turns_per_week. They are set in remote config.',
    );
    await expect(page.getByTestId('entitlements.dialog')).toBeVisible();
  });

  test('a phone shows one card per key, read-only, with no Edit', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 800 });
    await open(page);
    await expect(page.getByTestId('entitlements.cards').locator('> li')).toHaveCount(6);
    await expect(page.getByTestId('entitlements.edit')).toHaveCount(0);
    await expect(page.getByText('Use a screen at least 1024 pixels wide')).toBeVisible();
    expect(await violations(page)).toEqual([]);
  });

  // P-1253 (TRX-1027; GAP-MOD10-123): a change already waiting for a second admin.
  test('a change waiting: said and linked, and Edit is off until it is decided', async ({
    page,
  }) => {
    await mockSystem(page);
    const console = await fakeConsoleApi(page, { permissions: MANAGE });
    answerPlans(console, { matrix: true });
    await page.goto('/revenue/entitlements');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    const waiting = page.getByTestId('entitlements.waiting');
    await expect(waiting).toContainText('A change to the matrix is waiting for approval');
    await expect(waiting.getByTestId('rbac.view-request')).toHaveAttribute(
      'href',
      `/access/approvals/${WAITING_APPROVAL}`,
    );
    await expect(page.getByTestId('entitlements.edit')).toBeDisabled();
    expect(console.sent(PUT)).toEqual([]);
    expect(await violations(page)).toEqual([]);
  });

  test('nothing waiting: no notice, and Edit is on', async ({ page }) => {
    await open(page, { permissions: MANAGE });
    await expect(page.getByTestId('entitlements.waiting')).toHaveCount(0);
    await expect(page.getByTestId('entitlements.edit')).toBeEnabled();
  });
});
