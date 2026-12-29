import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import {
  INVOICE,
  PDF_URL,
  SANDBOX_SUB,
  STORE_SUB,
  UPGRADE_TX,
  WEB_SUB,
  answerBilling,
} from './support/billing';
import { fakeConsoleApi, problem, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { mockSystem } from './support/shell';

// Admin spec A19's ledger (MOD-10-ADM-01, P-0888; TRX-663): subscriptions, transactions and
// invoices under billing.read; US dollars with two decimals, the credit as "− $1.67 credit", the
// local charge for reference, sandbox badged; a store-billed plan managed in the store with no
// control; the invoice PDF by a signed link on the click; the member's short id to Member 360.

const FINANCE = ['billing.read', 'users.read'];

const open = async (page: Page, path: string, initial: Partial<Omit<FakeState, 'calls'>> = {}) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: FINANCE, ...initial });
  const fake = answerBilling(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return { console, ...fake };
};

test.describe('the A19 ledger (P-0888)', () => {
  test('subscriptions: newest first, provider and sandbox badge, the tabs and the nav item', async ({
    page,
  }) => {
    await open(page, '/revenue/subscriptions');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Subscriptions');
    await expect(page.getByRole('link', { name: 'Subscriptions' }).first()).toHaveAttribute(
      'aria-current',
      'page',
    );
    const table = page.getByTestId('billing.subscriptions_table');
    await expect(table.getByTestId('billing.provider')).toHaveText([
      'Flutterwave (web)',
      'App Store',
      'Google PlaySandbox',
    ]);
    await expect(table.getByTestId('billing.sandbox')).toHaveCount(1);
    await expect(table.getByTestId('billing.member').first()).toHaveText('000abcd1');
    expect(await violations(page)).toEqual([]);
  });

  test('a filter is in the URL; the empty state says so', async ({ page }) => {
    await open(page, '/revenue/subscriptions');
    await page.getByTestId('billing.provider_filter').selectOption('app_store');
    await expect(page).toHaveURL(/provider=app_store/);
    await expect(page.getByTestId('billing.provider')).toHaveText(['App Store']);
    await page.getByTestId('billing.status_filter').selectOption('lapsed');
    await expect(page.getByTestId('billing.empty')).toContainText('Nothing matches these filters.');
  });

  test('P-1203: a flagged store trial is marked on the list, filtered by, and shown on its subscription', async ({
    page,
  }) => {
    await open(page, '/revenue/subscriptions');
    const table = page.getByTestId('billing.subscriptions_table');
    await expect(table.getByTestId('billing.trial_flag')).toHaveText([
      'Trial already used by this person',
    ]);
    await page.getByTestId('billing.trial_flag_filter').selectOption('any');
    await expect(page).toHaveURL(/trial_flag=any/);
    await expect(page.getByTestId('billing.provider')).toHaveText(['App Store']);
    await page.getByTestId('billing.trial_flag_filter').selectOption('identity_unavailable');
    await expect(page.getByTestId('billing.empty')).toContainText('Nothing matches these filters.');
    expect(await violations(page)).toEqual([]);

    await page.goto(`/revenue/subscriptions/${STORE_SUB}`);
    await expect(
      page.getByTestId('billing.event').filter({ hasText: 'trial_started' }),
    ).toContainText('Trial already used by this person');
    await expect(page.getByTestId('billing.trial')).toHaveText(
      'Store trial, flagged: Trial already used by this person. The store granted it; nothing was revoked.',
    );
  });

  test('a store-billed plan is managed in the store: no control calls our server', async ({
    page,
  }) => {
    await open(page, `/revenue/subscriptions/${STORE_SUB}`);
    await expect(page.getByTestId('billing.store_managed')).toContainText(
      'Managed in the App Store',
    );
    // Created, its flagged store trial (P-1203) and the upgrade.
    await expect(page.getByTestId('billing.timeline').getByTestId('billing.event')).toHaveCount(3);
    await expect(page.getByRole('button', { name: /cancel|resume|pause|change/i })).toHaveCount(0);
  });

  test('a web plan: no store panel; its upgrade with the credit; links to the payment', async ({
    page,
  }) => {
    await open(page, `/revenue/subscriptions/${WEB_SUB}`);
    await expect(page.getByTestId('billing.store_managed')).toHaveCount(0);
    const payments = page.getByTestId('billing.payments');
    await expect(payments).toContainText('$9.75');
    await expect(payments.getByTestId('billing.credit')).toHaveText('− $1.67 credit');
    // P-1080 (TRX-856): the spoken form is visually hidden text, not an aria-label.
    await expect(payments.getByTestId('billing.credit.words')).toHaveText(
      'credit of 1 dollar 67 cents',
    );
  });

  test('transactions: USD, the credit, the local charge for reference; filter by kind', async ({
    page,
  }) => {
    await open(page, '/revenue/transactions');
    const table = page.getByTestId('billing.transactions_table');
    await expect(table.getByTestId('billing.amount')).toHaveText(['$2.50', '$9.75', '$2.50']);
    await expect(table.getByTestId('billing.amount.words').nth(1)).toHaveText('9 dollars 75 cents');
    await expect(table.getByTestId('billing.credit')).toHaveText(['− $1.67 credit']);
    await expect(table.getByTestId('billing.charged').nth(1)).toHaveText('NGN 15,600.00');
    await page.getByTestId('billing.kind_filter').selectOption('upgrade');
    await expect(page).toHaveURL(/kind=upgrade/);
    await expect(table.getByTestId('billing.amount')).toHaveText(['$9.75']);
  });

  test('a transaction: its invoice and PDF by a signed link on the click', async ({ page }) => {
    const { console } = await open(page, `/revenue/transactions/${UPGRADE_TX}`);
    await expect(page.getByTestId('billing.charged')).toContainText('reference only');
    await expect(page.getByTestId('billing.invoice')).toContainText('INV-2026-0042');
    await expect(page.getByTestId('billing.invoice')).toContainText('$8.08');
    // The signed link opens in a new tab: the browser asks for exactly that URL (a stub PDF).
    await page
      .context()
      .route(PDF_URL, (route) =>
        route.fulfill({ status: 200, contentType: 'application/pdf', body: '%PDF-1.4' }),
      );
    const opened = page.context().waitForEvent('request', (request) => request.url() === PDF_URL);
    await page.getByTestId('billing.pdf').click();
    expect((await opened).url()).toBe(PDF_URL);
    expect(console.state.calls.filter((c) => c.path.endsWith(`${INVOICE}/pdf`))).toHaveLength(1);
  });

  test('P-1014: the tab opens inside the click, before the link is asked for; a refusal closes it', async ({
    page,
  }) => {
    const { console } = await open(page, `/revenue/transactions/${UPGRADE_TX}`);
    console.answer(`GET /admin/v1/billing/invoices/${INVOICE}/pdf`, () =>
      problem(409, 'not_rendered'),
    );
    const popup = page.waitForEvent('popup');
    await page.getByTestId('billing.pdf').click();
    const tab = await popup;
    // The refusal closes the tab it had opened.
    // (It may close before this line runs, so its state is polled, not its event awaited.)
    await expect.poll(() => tab.isClosed()).toBe(true);
    expect(console.state.calls.filter((c) => c.path.endsWith(`${INVOICE}/pdf`))).toHaveLength(1);
  });

  test('invoices: newest first; one not rendered says so and offers no link', async ({ page }) => {
    await open(page, '/revenue/invoices');
    await expect(page.getByTestId('billing.invoice_number')).toHaveText([
      'INV-2026-0043',
      'INV-2026-0042',
    ]);
    await expect(page.getByTestId('billing.pdf_pending')).toHaveCount(1);
    await expect(page.getByTestId('billing.pdf')).toHaveCount(1);
  });

  test('an unknown subscription is said plainly', async ({ page }) => {
    await open(page, '/revenue/subscriptions/0191a2b3-c4d5-7e6f-8a9b-810000000099');
    await expect(page.getByTestId('billing.not_found')).toBeVisible();
  });

  test('without users.read the member is its short id as text, not a link', async ({ page }) => {
    await open(page, `/revenue/subscriptions/${SANDBOX_SUB}`, { permissions: ['billing.read'] });
    await expect(page.getByTestId('billing.member')).toHaveText('000abcd1');
    await expect(page.getByTestId('billing.member')).not.toHaveAttribute('href', /.*/);
  });

  test('without billing.read the ledger is refused', async ({ page }) => {
    await mockSystem(page);
    await fakeConsoleApi(page, { permissions: ['reports.read'] });
    await page.goto('/revenue/subscriptions');
    await expect(page.getByTestId('billing.subscriptions_table')).toHaveCount(0);
  });
});
