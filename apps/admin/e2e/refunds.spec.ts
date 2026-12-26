import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import { MEMBER, STORE_TX, UPGRADE_TX } from './support/billing';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import {
  APPROVAL,
  FAILED_REFUND,
  LOST_DISPUTE,
  OPEN_DISPUTE,
  PENDING_REFUND,
  answerRefunds,
} from './support/refunds';
import { mockSystem } from './support/shell';

// Admin spec A20 (MOD-10-ADM-02, P-0890; TRX-665): refunds (a request is sent for a second
// admin's approval, never more than is left, Apple's purchases not offered) and Flutterwave
// disputes (the evidence built, reviewed and kept by section, then declined with a comment, or
// accepted; a lost one suggests a restriction). Each write takes a typed reason and an
// Idempotency-Key; the controls show only to the permission's holders.

const READ = ['billing.read', 'users.read'];
const FINANCE = [...READ, 'billing.refund', 'billing.disputes'];

const open = async (
  page: Page,
  path: string,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  fake: Parameters<typeof answerRefunds>[1] = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: FINANCE, ...initial });
  const made = answerRefunds(console, fake);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return { console, ...made };
};

test.describe('A20 refunds (P-0890)', () => {
  test('a payment offers its refund; Apple’s does not; nor without billing.refund', async ({
    page,
  }) => {
    await open(page, `/revenue/transactions/${UPGRADE_TX}`);
    await expect(page.getByTestId('billing.refund_link')).toHaveAttribute(
      'href',
      `/revenue/refunds/new?transaction_id=${UPGRADE_TX}`,
    );
    await page.goto(`/revenue/transactions/${STORE_TX}`);
    await expect(page.getByTestId('billing.amount')).toBeVisible();
    await expect(page.getByTestId('billing.refund_link')).toHaveCount(0);
  });

  test('no refund link for a reader', async ({ page }) => {
    await open(page, `/revenue/transactions/${UPGRADE_TX}`, { permissions: READ });
    await expect(page.getByTestId('billing.amount')).toBeVisible();
    await expect(page.getByTestId('billing.refund_link')).toHaveCount(0);
  });

  test('a refund: at most what is left, a reason, the plan, a note; sent for approval', async ({
    page,
  }) => {
    const { console } = await open(page, `/revenue/refunds/new?transaction_id=${UPGRADE_TX}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Refund this payment');
    // P-1080 (TRX-856): the figures are shown, and the amount is read in words.
    const remainder = page.getByTestId('refund.remainder');
    await expect(remainder.locator('[aria-hidden="true"]')).toHaveText('$9.75');
    await expect(remainder.locator('.sr-only')).toHaveText('9 dollars 75 cents');
    await expect(page.getByTestId('refund.four_eyes')).toHaveText(
      'A second admin must approve every refund before anything is paid back.',
    );
    await expect(page.getByTestId('refund.reason').locator('option')).toHaveText([
      'Choose a reason',
      'Member asked',
      'Charged twice',
      'Service problem',
      'Goodwill',
    ]);
    await page.getByTestId('refund.amount').fill('9.76');
    await page.getByTestId('refund.send').click();
    const form = page.getByTestId('refund.form');
    await expect(form).toContainText('That is more than is left to refund.');
    await expect(form).toContainText('Choose a refund reason.');
    await expect(form).toContainText('Choose what happens to the plan.');
    expect(console.sent('POST /admin/v1/billing/refunds')).toEqual([]);

    await page.getByTestId('refund.amount').fill('5');
    await page.getByTestId('refund.reason').selectOption('service_issue');
    await page.getByTestId('refund.access_revoke_now').check();
    await page.getByTestId('refund.note').fill('Calls failed for three days');
    await page.getByTestId('refund.send').click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    expect(console.sent('POST /admin/v1/billing/refunds')).toEqual([
      {
        transaction_id: UPGRADE_TX,
        amount_usd_cents: 500,
        refund_reason: 'service_issue',
        access_action: 'revoke_now',
        reason: 'Calls failed for three days',
      },
    ]);
    expect(console.keys('POST /admin/v1/billing/refunds')[0]).toBeTruthy();
    expect(await violations(page)).toEqual([]);

    // P-1014: the form starts empty after the 202, so a second press asks for a new refund's
    // details and sends nothing.
    await expect(page.getByTestId('refund.amount')).toHaveValue('');
    await expect(page.getByTestId('refund.reason')).toHaveValue('');
    await expect(page.getByTestId('refund.access_revoke_now')).not.toBeChecked();
    await expect(page.getByTestId('refund.note')).toHaveValue('');
    await page.getByTestId('refund.send').click();
    expect(console.sent('POST /admin/v1/billing/refunds')).toHaveLength(1);
  });

  test('Apple refunds App Store purchases: no form', async ({ page }) => {
    await open(page, `/revenue/refunds/new?transaction_id=${STORE_TX}`);
    await expect(page.getByTestId('refund.app_store')).toContainText(
      'Apple handles App Store refunds.',
    );
    await expect(page.getByTestId('refund.form')).toHaveCount(0);
  });

  test('the list: who asked, the approval, status filter in the URL', async ({ page }) => {
    await open(page, '/revenue/refunds');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Refunds');
    const table = page.getByTestId('refunds.table');
    await expect(table.getByTestId('refunds.status')).toHaveText([
      'pending_approval',
      'failed',
      'succeeded',
    ]);
    await expect(table).toContainText('System');
    await expect(table).toContainText('Refunded by the store');
    await expect(table.getByRole('link', { name: APPROVAL.slice(-8) })).toHaveAttribute(
      'href',
      `/access/approvals/${APPROVAL}`,
    );
    await page.getByTestId('refunds.status_filter').selectOption('failed');
    await expect(page).toHaveURL(/status=failed/);
    await expect(table.getByTestId('refunds.status')).toHaveText(['failed']);
    expect(await violations(page)).toEqual([]);
  });

  test('a refund waiting for approval links to it; a failed one says why', async ({ page }) => {
    await open(page, `/revenue/refunds/${PENDING_REFUND}`);
    await expect(page.getByTestId('refund.awaiting')).toContainText(
      'Waiting for a second admin to approve it.',
    );
    await page.goto(`/revenue/refunds/${FAILED_REFUND}`);
    await expect(page.getByTestId('refund.failed')).toContainText(
      'Transaction already refunded at the provider',
    );
  });
});

test.describe('A20 disputes (P-0890)', () => {
  test('the list: soonest due, a countdown, and the tab bar marks Disputes', async ({ page }) => {
    await open(page, '/revenue/disputes');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Disputes');
    await expect(
      page.getByTestId('refunds.tabs').getByRole('link', { name: 'Disputes' }),
    ).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('disputes.due')).toContainText('left');
    await expect(page.getByTestId('disputes.status')).toHaveText(['needs_response', 'lost']);
    expect(await violations(page)).toEqual([]);
  });

  test('build the evidence, leave a section out, and decline with a comment', async ({ page }) => {
    const { console } = await open(page, `/revenue/disputes/${OPEN_DISPUTE}`);
    await expect(page.getByTestId('dispute.not_built')).toBeVisible();
    await expect(page.getByTestId('dispute.pdf_pending')).toContainText(
      'The evidence PDF and its upload to Flutterwave are not built yet.',
    );
    await page.getByTestId('dispute.build').click();
    await page.getByTestId('dispute.dialog_reason').fill('Answer the chargeback FLW-CB-7781');
    await page.getByTestId('dispute.confirm').click();
    await expect(page.getByTestId('dispute.section_service')).toContainText('messages_sent');
    await expect(page.getByTestId('dispute.keep_communications')).toBeDisabled();
    await expect(page.getByTestId('dispute.sending')).toHaveText('Sending 6 evidence sections.');
    await page.getByTestId('dispute.keep_purchase_context').uncheck();
    await expect(page.getByTestId('dispute.sending')).toHaveText('Sending 5 evidence sections.');

    await page.getByTestId('dispute.comment').fill('No');
    await page.getByTestId('dispute.decline').click();
    await expect(page.getByTestId('dispute.answer')).toContainText('Write 5 to 500 characters.');
    expect(console.sent(`POST /admin/v1/billing/disputes/${OPEN_DISPUTE}/submit`)).toEqual([]);

    await page
      .getByTestId('dispute.comment')
      .fill('The member used the plan for 14 days after paying with 3-D Secure.');
    await page.getByTestId('dispute.reason').fill('Service delivered; decline');
    await page.getByTestId('dispute.decline').click();
    await expect(page.getByTestId('dispute.decision')).toContainText('Declined by admin');
    await expect(page.getByTestId('dispute.answer')).toHaveCount(0);
    expect(console.sent(`POST /admin/v1/billing/disputes/${OPEN_DISPUTE}/submit`)).toEqual([
      {
        comment: 'The member used the plan for 14 days after paying with 3-D Secure.',
        reason: 'Service delivered; decline',
        sections: ['receipt', 'terms', 'refund_policy', 'service', 'three_ds'],
      },
    ]);
    expect(console.sent(`POST /admin/v1/billing/disputes/${OPEN_DISPUTE}/evidence-pack`)).toEqual([
      { reason: 'Answer the chargeback FLW-CB-7781' },
    ]);
  });

  test('accept: a reason, then it closes', async ({ page }) => {
    const { console } = await open(page, `/revenue/disputes/${OPEN_DISPUTE}`);
    await page.getByTestId('dispute.accept').click();
    await expect(page.getByTestId('dispute.dialog')).toContainText(
      'The amount stays with the member and the dispute closes.',
    );
    await page.getByTestId('dispute.dialog_reason').fill('Member was double charged');
    await page.getByTestId('dispute.confirm').click();
    await expect(page.getByTestId('dispute.decision')).toContainText('Accepted by admin');
    expect(console.sent(`POST /admin/v1/billing/disputes/${OPEN_DISPUTE}/accept`)).toEqual([
      { reason: 'Member was double charged' },
    ]);
    expect(await violations(page)).toEqual([]);
  });

  test('P-1014: an accept that gets no answer stays open with its reason; sending again carries the same key', async ({
    page,
  }) => {
    const { console } = await open(page, `/revenue/disputes/${OPEN_DISPUTE}`);
    const operation = `POST /admin/v1/billing/disputes/${OPEN_DISPUTE}/accept`;
    console.dropNext(operation);
    await page.getByTestId('dispute.accept').click();
    await page.getByTestId('dispute.dialog_reason').fill('Member was double charged');
    await page.getByTestId('dispute.confirm').click();
    await expect(
      page.getByText('No answer came back, so it may or may not have gone through.', {
        exact: false,
      }),
    ).toBeVisible();
    await expect(page.getByTestId('dispute.dialog')).toBeVisible();
    await expect(page.getByTestId('dispute.dialog_reason')).toHaveValue(
      'Member was double charged',
    );
    await page.getByTestId('dispute.confirm').click();
    await expect(page.getByTestId('dispute.decision')).toContainText('Accepted by admin');
    const keys = console.keys(operation);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });

  test('overdue says so', async ({ page }) => {
    await open(page, `/revenue/disputes/${OPEN_DISPUTE}`, {}, { dueInHours: -2 });
    await expect(page.getByTestId('dispute.overdue')).toContainText(
      'The evidence deadline has passed.',
    );
  });

  test('a lost dispute suggests a restriction and offers no answer', async ({ page }) => {
    await open(page, `/revenue/disputes/${LOST_DISPUTE}`);
    await expect(page.getByTestId('dispute.restrict_link')).toHaveAttribute(
      'href',
      `/members/${MEMBER}`,
    );
    await expect(page.getByTestId('dispute.answer')).toHaveCount(0);
  });

  test('a reader sees the dispute, not the answer', async ({ page }) => {
    await open(page, `/revenue/disputes/${OPEN_DISPUTE}`, { permissions: READ });
    await expect(page.getByTestId('dispute.summary')).toBeVisible();
    await expect(page.getByTestId('dispute.answer')).toHaveCount(0);
    await expect(page.getByTestId('dispute.build')).toHaveCount(0);
  });
});
