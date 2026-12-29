import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import { GOOD_CODE, fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { PREMIUM_APP_STORE, WAITING_APPROVAL, answerPlans } from './support/plans';
import { mockSystem } from './support/shell';

// Admin spec A21 (MOD-10-ADM-03, P-1209): the plans read-only; the price versions, current or every
// one, with "Not set" on a `TBD:` store id; a new version (product and provider from the list, the
// amount in dollars sent as cents, a trial for Premium only, the current version shown before
// sending, a lower amount warned) and a close, each sent for a second plans.manage holder's
// approval with a reason and an Idempotency-Key. No store product id is ever sent (GAP-MOD10-91).

const READ = ['billing.read'];
const MANAGE = [...READ, 'plans.manage'];

const open = async (page: Page, path: string, initial: Partial<Omit<FakeState, 'calls'>> = {}) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: MANAGE, ...initial });
  const made = answerPlans(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return { console, ...made };
};

test.describe('A21 plans and prices (P-1209)', () => {
  test('the plans: read-only rows with their names, and the tabs and nav item', async ({
    page,
  }) => {
    await open(page, '/revenue/plans');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Plans');
    await expect(page.getByTestId('plans.name')).toHaveText(['Free', 'Premium', 'Gold']);
    await expect(page.getByTestId('plans.table')).toContainText('CLASSIC');
    await expect(page.getByTestId('plans.tabs').getByRole('link')).toHaveText([
      'Plans',
      'Prices',
      'Entitlements',
      'Trials',
    ]);
    await expect(
      page.getByTestId('plans.tabs').getByRole('link', { name: 'Plans' }),
    ).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('link', { name: 'Plans and prices' }).first()).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(await violations(page)).toEqual([]);
  });

  test('the prices: current versions, "Not set" on a TBD id, and the history', async ({ page }) => {
    const { console } = await open(page, '/revenue/prices');
    const table = page.getByTestId('plans.prices');
    await expect(page.getByTestId('plans.product')).toHaveCount(4);
    await expect(page.getByTestId('plans.not_set')).toHaveCount(1);
    await expect(page.getByTestId('plans.not_set')).toHaveText('Not set');
    await expect(table).toContainText('TBD:premium_monthly:flutterwave');
    await expect(table).toContainText('Flutterwave (web)');
    await expect(page.getByTestId('plans.amount')).toContainText([
      '$2.50',
      '$2.50',
      '$9.75',
      '$1.00',
    ]);
    // Every open version offers Close to a plans.manage holder.
    await expect(page.getByTestId('plans.close')).toHaveCount(4);
    expect(await violations(page)).toEqual([]);

    await page.getByTestId('plans.history').check();
    await expect(page).toHaveURL(/history=true/);
    await expect(page.getByTestId('plans.product')).toHaveCount(5);
    await expect(page.getByTestId('plans.amount')).toContainText(['$2.00']);
    // The closed version has no Close.
    await expect(page.getByTestId('plans.close')).toHaveCount(4);
    const reads = console.state.calls
      .filter((call) => call.method === 'GET' && call.path === '/admin/v1/prices')
      .map((call) => call.query);
    expect(reads).toEqual(['history=false', 'history=true']);
  });

  test('close an open version: a reason, then sent for approval', async ({ page }) => {
    const { console } = await open(page, '/revenue/prices');
    await page
      .getByRole('button', { name: 'Close Premium · monthly on App Store, version 2' })
      .click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('Close Premium · monthly on App Store, version 2?');
    await dialog.getByLabel('Reason').fill('Moving to the new store product');
    await dialog.getByRole('button', { name: 'Send the close for approval' }).click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    expect(console.sent(`POST /admin/v1/prices/${PREMIUM_APP_STORE}/close`)).toEqual([
      { reason: 'Moving to the new store product' },
    ]);
    expect(console.keys(`POST /admin/v1/prices/${PREMIUM_APP_STORE}/close`)[0]).toBeTruthy();
  });

  test('a reader sees no New or Close, and the new page says why', async ({ page }) => {
    await open(page, '/revenue/prices', { permissions: READ });
    await expect(page.getByTestId('plans.product')).toHaveCount(4);
    await expect(page.getByTestId('plans.new')).toHaveCount(0);
    await expect(page.getByTestId('plans.close')).toHaveCount(0);
    await page.goto('/revenue/prices/new');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('New price version');
    await expect(page.getByTestId('plans.form')).toHaveCount(0);
    await expect(page.getByText('You need the permission to manage plans')).toBeVisible();
  });

  test('a new version: pickers from the list, trial for Premium only, warnings, sent for approval', async ({
    page,
  }) => {
    const { console } = await open(page, '/revenue/prices');
    await page.getByTestId('plans.new').click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('New price version');
    await expect(page.getByTestId('plans.four_eyes')).toHaveText(
      'Another admin who can manage plans must approve this before anything changes.',
    );
    await expect(page.getByTestId('plans.field_product').locator('option')).toHaveText([
      'Choose a product',
      'Premium · monthly',
      'Gold · monthly',
      'Black Badge · one-off',
    ]);
    // No store product id is ever offered.
    await expect(page.getByLabel(/store product id/i)).toHaveCount(0);

    // Nothing is sent until every field is right.
    await page.getByTestId('plans.send').click();
    await expect(page.getByTestId('rbac.error-summary')).toContainText('Choose a product.');
    expect(console.sent('POST /admin/v1/prices')).toEqual([]);

    // The Black Badge (no plan) and Gold: no trial; the plan comes from the API's rows.
    await page.getByTestId('plans.field_product').selectOption('black_badge');
    await expect(page.getByTestId('plans.field_trial_days')).toHaveCount(0);
    await page.getByTestId('plans.field_product').selectOption('gold_monthly');
    await expect(page.getByTestId('plans.field_trial_days')).toHaveCount(0);
    await expect(page.getByTestId('plans.field_provider').locator('option')).toHaveText([
      'Choose a provider',
      'Google Play',
    ]);

    // Premium: a trial, the providers it has, the current version before sending.
    await page.getByTestId('plans.field_product').selectOption('premium_monthly');
    await expect(page.getByTestId('plans.field_trial_days')).toBeVisible();
    await expect(page.getByTestId('plans.field_provider').locator('option')).toHaveText([
      'Choose a provider',
      'App Store',
      'Flutterwave (web)',
    ]);
    await page.getByTestId('plans.field_provider').selectOption('flutterwave');
    await expect(page.getByTestId('plans.current_amount')).toHaveText('$2.50');
    await expect(page.getByTestId('plans.current_store_id')).toContainText('Not set');
    await expect(page.getByTestId('plans.tbd_warning')).toBeVisible();

    await page.getByTestId('plans.field_provider').selectOption('app_store');
    await expect(page.getByTestId('plans.tbd_warning')).toHaveCount(0);
    // The trial starts from the current version's, shown in the checklist (review of #1163).
    await expect(page.getByTestId('plans.field_trial_days')).toHaveValue('3');
    await expect(page.getByTestId('plans.current_trial_days')).toHaveText('3');
    await page.getByTestId('plans.field_amount').fill('1.234');
    await page.getByTestId('plans.field_trial_days').fill('31');
    await page.getByTestId('plans.send').click();
    const summary = page.getByTestId('rbac.error-summary');
    await expect(summary).toContainText('Enter an amount in dollars and cents, more than 0.');
    await expect(summary).toContainText('Enter a whole number of trial days from 0 to 30.');
    expect(console.sent('POST /admin/v1/prices')).toEqual([]);

    // A lower amount is a warning, not a refusal.
    await page.getByTestId('plans.field_amount').fill('1.99');
    await expect(page.getByTestId('plans.lower_warning')).toBeVisible();
    await page.getByTestId('plans.field_amount').fill('2.99');
    await expect(page.getByTestId('plans.lower_warning')).toHaveCount(0);
    await page.getByTestId('plans.field_amount').fill('1.99');
    await page.getByTestId('plans.field_trial_days').fill('7');
    await page.getByTestId('rbac.reason').fill('Owner set the December price');
    await expect(violations(page)).resolves.toEqual([]);
    await page.getByTestId('plans.send').click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    expect(console.sent('POST /admin/v1/prices')).toEqual([
      {
        product: 'premium_monthly',
        provider: 'app_store',
        amount_usd_cents: 199,
        trial_days: 7,
        reason: 'Owner set the December price',
      },
    ]);
    expect(console.keys('POST /admin/v1/prices')[0]).toBeTruthy();
    // The form starts empty after the 202.
    await expect(page.getByTestId('plans.field_product')).toHaveValue('');
    expect(await violations(page)).toEqual([]);
  });

  test('a Premium amount-only change keeps the current trial days (P-1209 review)', async ({
    page,
  }) => {
    const { console } = await open(page, '/revenue/prices/new');
    await page.getByTestId('plans.field_product').selectOption('premium_monthly');
    await page.getByTestId('plans.field_provider').selectOption('app_store');
    await page.getByTestId('plans.field_amount').fill('2.75');
    await page.getByTestId('rbac.reason').fill('Owner set the December price');
    await page.getByTestId('plans.send').click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    expect(console.sent('POST /admin/v1/prices')).toEqual([
      {
        product: 'premium_monthly',
        provider: 'app_store',
        amount_usd_cents: 275,
        trial_days: 3,
        reason: 'Owner set the December price',
      },
    ]);
  });

  test('a new version asks "Confirm it\'s you" when the API wants a fresh check', async ({
    page,
  }) => {
    const { console } = await open(page, '/revenue/prices/new');
    console.state.recentlyVerified = false;
    await page.getByTestId('plans.field_product').selectOption('gold_monthly');
    await page.getByTestId('plans.field_provider').selectOption('google_play');
    await page.getByTestId('plans.field_amount').fill('10');
    await page.getByTestId('rbac.reason').fill('Owner set the December price');
    await page.getByTestId('plans.send').click();
    await expect(page.getByTestId('step-up')).toContainText(
      'Needed to ask for a new price version.',
    );
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    const bodies = console.sent('POST /admin/v1/prices');
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toEqual({
      product: 'gold_monthly',
      provider: 'google_play',
      amount_usd_cents: 1000,
      trial_days: 0,
      reason: 'Owner set the December price',
    });
    // The retry after the check is the same action: the same key, so it runs once.
    const keys = console.keys('POST /admin/v1/prices');
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });

  // P-1253 (TRX-1027; GAP-MOD10-123): a change already waiting for a second admin.
  test('a price with a change waiting: the row says so and links to it, and the form sends no second one', async ({
    page,
  }) => {
    await mockSystem(page);
    const console = await fakeConsoleApi(page, { permissions: MANAGE });
    answerPlans(console, { price: PREMIUM_APP_STORE });
    await page.goto('/revenue/prices');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    const waiting = page.getByTestId('plans.waiting');
    await expect(waiting).toHaveCount(1);
    await expect(waiting).toContainText('Change waiting for approval');
    await expect(waiting.getByTestId('rbac.view-request')).toHaveAttribute(
      'href',
      `/access/approvals/${WAITING_APPROVAL}`,
    );
    // The other open versions still offer Close.
    await expect(page.getByTestId('plans.close')).toHaveCount(3);

    await page.getByTestId('plans.new').click();
    await page.getByTestId('plans.field_product').selectOption('premium_monthly');
    await page.getByTestId('plans.field_provider').selectOption('app_store');
    await expect(page.getByTestId('plans.price_waiting')).toContainText(
      'A change to this price is waiting for approval',
    );
    await expect(page.getByTestId('plans.send')).toBeDisabled();
    expect(console.sent('POST /admin/v1/prices')).toEqual([]);
    // Another provider of the same product has nothing waiting.
    await page.getByTestId('plans.field_provider').selectOption('flutterwave');
    await expect(page.getByTestId('plans.price_waiting')).toHaveCount(0);
    await expect(page.getByTestId('plans.send')).toBeEnabled();
    expect(await violations(page)).toEqual([]);
  });
});
