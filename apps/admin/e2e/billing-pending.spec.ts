import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import { LATE_TX, UNMATCHED_TX, WAITING_TX } from './support/billing';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { answerRefunds } from './support/refunds';
import { mockSystem } from './support/shell';

// Admin spec A19's waiting payments (P-1311, TRX-1085; the API is P-1301's, TRX-1075): every paid
// row not yet fulfilled, oldest first, with why it waits and what settles it. An unmatched renewal
// (maybe the member's real renewal) offers Investigate first, and its refund needs the admin's
// tick as well as the refund reason; a 409 `renewal_unmatched_review` shows the same tick.

const READ = ['billing.read', 'users.read'];
const FINANCE = [...READ, 'billing.refund'];

const open = async (page: Page, path: string, initial: Partial<Omit<FakeState, 'calls'>> = {}) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: FINANCE, ...initial });
  answerRefunds(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return { console };
};

const fillRefund = async (page: Page, { reason = true } = {}) => {
  await page.getByTestId('refund.amount').fill('13');
  if (reason) await page.getByTestId('refund.reason').selectOption('duplicate');
  const access = page.getByTestId('refund.access_revoke_now');
  if (await access.count()) await access.check();
  await page.getByTestId('refund.note').fill('Charged twice on the same day');
};

test.describe('A19 waiting payments (P-1311)', () => {
  test('the list: oldest first, the cause, the next step, and the actions in that order', async ({
    page,
  }) => {
    await open(page, '/revenue/pending');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Pending fulfilment');
    await expect(
      page.getByTestId('billing.tabs').getByRole('link', { name: 'Pending fulfilment' }),
    ).toHaveAttribute('aria-current', 'page');
    const table = page.getByTestId('billing.pending_table');
    await expect(table.getByTestId('billing.pending_cause')).toHaveText([
      'May be a real renewal',
      'Black Badge not given yet',
    ]);
    await expect(table.getByTestId('billing.pending_next')).toHaveText([
      'Look into it before any refund',
      'Refund',
    ]);
    const [unmatched, badge] = [
      table.getByTestId('billing.pending_actions').nth(0),
      table.getByTestId('billing.pending_actions').nth(1),
    ];
    await expect(unmatched.getByRole('link')).toHaveText(['Investigate', 'Refund']);
    await expect(badge.getByRole('link')).toHaveText(['Refund', 'Investigate']);
    await expect(unmatched.getByTestId('billing.pending_investigate')).toHaveAttribute(
      'href',
      `/revenue/transactions/${UNMATCHED_TX}`,
    );
    await expect(badge.getByTestId('billing.pending_refund')).toHaveAttribute(
      'href',
      `/revenue/refunds/new?transaction_id=${WAITING_TX}`,
    );
    expect(await violations(page)).toEqual([]);

    await unmatched.getByTestId('billing.pending_investigate').click();
    await expect(page).toHaveURL(`/revenue/transactions/${UNMATCHED_TX}`);
  });

  test('a reader sees Investigate only', async ({ page }) => {
    await open(page, '/revenue/pending', { permissions: READ });
    const table = page.getByTestId('billing.pending_table');
    await expect(table.getByTestId('billing.pending_investigate')).toHaveCount(2);
    await expect(table.getByTestId('billing.pending_refund')).toHaveCount(0);
  });

  test('none waiting: the empty state', async ({ page }) => {
    await mockSystem(page);
    const console = await fakeConsoleApi(page, { permissions: FINANCE });
    answerRefunds(console);
    console.answer('GET /admin/v1/billing/pending-fulfilment', () => ({
      status: 200,
      json: { items: [], next_cursor: null },
    }));
    await page.goto('/revenue/pending');
    await expect(page.getByTestId('billing.empty')).toHaveText('No payment is waiting.');
  });

  test('an unmatched renewal: the tick and the refund reason are both required; then it is sent with the confirmation', async ({
    page,
  }) => {
    const { console } = await open(page, `/revenue/refunds/new?transaction_id=${UNMATCHED_TX}`);
    const check = page.getByTestId('refund.renewal_check');
    await expect(check).toContainText("Check the member's plan first");
    await expect(check.getByTestId('refund.renewal_investigate')).toHaveAttribute(
      'href',
      `/revenue/transactions/${UNMATCHED_TX}`,
    );

    // The tick alone is not enough: the refund reason is still asked for.
    await fillRefund(page, { reason: false });
    await page.getByTestId('refund.renewal_confirm').check();
    await page.getByTestId('refund.send').click();
    const summary = page.getByTestId('rbac.error-summary');
    await expect(summary.getByRole('link')).toHaveText(['Choose a refund reason.']);
    expect(console.sent('POST /admin/v1/billing/refunds')).toEqual([]);

    // The reason without the tick is not enough either.
    await page.getByTestId('refund.reason').selectOption('duplicate');
    await page.getByTestId('refund.renewal_confirm').uncheck();
    await page.getByTestId('refund.send').click();
    await expect(summary.getByRole('link')).toHaveText(["Confirm you checked the member's plan."]);
    expect(console.sent('POST /admin/v1/billing/refunds')).toEqual([]);

    await page.getByTestId('refund.renewal_confirm').check();
    await page.getByTestId('refund.send').click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    expect(console.sent('POST /admin/v1/billing/refunds')).toEqual([
      expect.objectContaining({
        transaction_id: UNMATCHED_TX,
        refund_reason: 'duplicate',
        confirm_unmatched_renewal: true,
      }),
    ]);
    expect(await violations(page)).toEqual([]);
  });

  test('a payment that became an unmatched renewal: the 409 shows the tick, and the resend confirms', async ({
    page,
  }) => {
    const { console } = await open(page, `/revenue/refunds/new?transaction_id=${LATE_TX}`);
    await expect(page.getByTestId('refund.renewal_check')).toHaveCount(0);
    await fillRefund(page);
    await page.getByTestId('refund.send').click();
    await expect(page.getByTestId('refund.refusal')).toContainText(
      'This payment may be a real renewal.',
    );
    await expect(page.getByTestId('refund.renewal_check')).toBeVisible();
    expect(console.sent('POST /admin/v1/billing/refunds')).toHaveLength(1);
    expect(console.sent('POST /admin/v1/billing/refunds')[0]).not.toHaveProperty(
      'confirm_unmatched_renewal',
    );

    await page.getByTestId('refund.renewal_confirm').check();
    await page.getByTestId('refund.send').click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    expect(console.sent('POST /admin/v1/billing/refunds')[1]).toMatchObject({
      transaction_id: LATE_TX,
      confirm_unmatched_renewal: true,
    });
  });

  test('any other waiting payment: no tick on its refund', async ({ page }) => {
    await open(page, `/revenue/refunds/new?transaction_id=${WAITING_TX}`);
    await expect(page.getByTestId('refund.form')).toBeVisible();
    await expect(page.getByTestId('refund.renewal_check')).toHaveCount(0);
  });
});
