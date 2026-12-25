import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import {
  DONE_HOOK,
  DRIFTED,
  FAILED_HOOK,
  MISSING,
  OPEN_ITEM,
  RUN,
  UNSIGNED_HOOK,
  answerBillingOps,
} from './support/billing-ops';
import { fakeConsoleApi, type FakeConsole, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { mockSystem } from './support/shell';

// Admin spec A19's operations (MOD-10-ADM-01, P-0911; TRX-686): drift with "Re-sync from
// provider", billing webhooks with "Replay" for a failed signed event only, reconciliation runs
// with "Mark explained" on an open difference. Each write takes a typed reason and sends an
// Idempotency-Key; the controls show only to the permission's holders.

const READ = ['billing.read', 'users.read'];
const OPS = [...READ, 'billing.webhooks_replay', 'billing.reconcile'];

const open = async (page: Page, path: string, initial: Partial<Omit<FakeState, 'calls'>> = {}) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: OPS, ...initial });
  const fake = answerBillingOps(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return { console, ...fake };
};

const confirmWith = async (page: Page, reason: string, note?: string) => {
  const dialog = page.getByTestId('billing.ops_dialog');
  await expect(dialog).toBeVisible();
  if (note !== undefined) await dialog.getByTestId('billing.ops_note').fill(note);
  await dialog.getByTestId('billing.ops_reason').fill(reason);
  await dialog.getByTestId('billing.ops_confirm').click();
};

test.describe('the A19 operations (P-0911)', () => {
  test('drift: the member, saved → computed, and a re-sync with a reason removes the row', async ({
    page,
  }) => {
    const { console } = await open(page, '/revenue/drift');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Drift');
    const table = page.getByTestId('billing.drift_table');
    await expect(table.getByTestId('billing.drift_role')).toHaveText('basic → premium (differs)');
    await expect(table.getByTestId('billing.drift_plan')).toHaveText('— → Premium (differs)');

    await table.getByTestId('billing.resync').click();
    // A reason too short is refused in the dialog, and nothing is sent.
    await confirmWith(page, 'no');
    await expect(page.getByText('Write a reason (5 to 2,000 characters).')).toBeVisible();
    expect(console.sent(`POST /admin/v1/billing/drift/${DRIFTED}/resync`)).toEqual([]);

    await page.getByTestId('billing.ops_reason').fill('Store says premium since Monday');
    await page.getByTestId('billing.ops_confirm').click();
    await expect(page.getByText('The member is re-synced.')).toBeVisible();
    await expect(page.getByTestId('billing.empty')).toHaveText('No member has drifted.');
    expect(console.sent(`POST /admin/v1/billing/drift/${DRIFTED}/resync`)).toEqual([
      { reason: 'Store says premium since Monday' },
    ]);
    expect(console.keys(`POST /admin/v1/billing/drift/${DRIFTED}/resync`)[0]).toBeTruthy();
  });

  // P-1014: a write that gets no answer stays open, with what was typed, and the second press
  // carries the same Idempotency-Key, so the API runs it once (drift, replay, explain).
  const keptOpen = async (page: Page, console: FakeConsole, operation: string, done: string) => {
    await expect(
      page.getByText('No answer came back, so it may or may not have gone through.', {
        exact: false,
      }),
    ).toBeVisible();
    await expect(page.getByTestId('billing.ops_dialog')).toBeVisible();
    await page.getByTestId('billing.ops_confirm').click();
    await expect(page.getByText(done)).toBeVisible();
    await expect(page.getByTestId('billing.ops_dialog')).toHaveCount(0);
    const keys = console.keys(operation);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  };

  test('P-1014: a re-sync that gets no answer keeps the dialog and its reason; sending again carries the same key', async ({
    page,
  }) => {
    const { console } = await open(page, '/revenue/drift');
    const operation = `POST /admin/v1/billing/drift/${DRIFTED}/resync`;
    console.dropNext(operation);
    await page.getByTestId('billing.drift_table').getByTestId('billing.resync').click();
    await confirmWith(page, 'Store says premium since Monday');
    await expect(page.getByTestId('billing.ops_reason')).toHaveValue(
      'Store says premium since Monday',
    );
    await keptOpen(page, console, operation, 'The member is re-synced.');
  });

  test('P-1014: a replay that gets no answer stays open; sending again carries the same key', async ({
    page,
  }) => {
    const { console } = await open(page, `/revenue/webhooks/${FAILED_HOOK}`);
    const operation = `POST /admin/v1/billing/webhooks/${FAILED_HOOK}/replay`;
    console.dropNext(operation);
    await page.getByTestId('billing.replay').click();
    await confirmWith(page, 'Provider timed out; retry now');
    await expect(page.getByTestId('billing.ops_reason')).toHaveValue(
      'Provider timed out; retry now',
    );
    await keptOpen(page, console, operation, 'The event is queued to be applied again.');
  });

  test('P-1014: a mark explained that gets no answer stays open with its note; sending again carries the same key', async ({
    page,
  }) => {
    const { console } = await open(page, `/revenue/reconciliation/${RUN}`);
    const operation = `POST /admin/v1/billing/reconciliation/items/${OPEN_ITEM}/explain`;
    console.dropNext(operation);
    await page.getByTestId('billing.explain').click();
    await confirmWith(
      page,
      'Checked with Flutterwave support',
      'Test charge refunded the same day',
    );
    await expect(page.getByTestId('billing.ops_note')).toHaveValue(
      'Test charge refunded the same day',
    );
    await keptOpen(page, console, operation, 'The difference is marked explained.');
  });

  test('drift without billing.webhooks_replay: the list, no re-sync', async ({ page }) => {
    await open(page, '/revenue/drift', { permissions: READ });
    await expect(page.getByTestId('billing.drift_table')).toBeVisible();
    await expect(page.getByTestId('billing.resync')).toHaveCount(0);
  });

  test('webhooks: newest first, the filters in the URL, a permanent error said', async ({
    page,
  }) => {
    const { console } = await open(page, '/revenue/webhooks');
    const table = page.getByTestId('billing.webhooks_table');
    await expect(table.getByTestId('billing.webhook_status')).toHaveText([
      'failed',
      'failed',
      'processed',
    ]);
    await expect(table.getByText('bad_signature · will not pass on a retry')).toBeVisible();

    await page.getByTestId('billing.webhook_provider_filter').selectOption('revenuecat');
    await expect(page).toHaveURL(/provider=revenuecat/);
    await expect(table.getByTestId('billing.webhook_status')).toHaveText(['failed']);
    await page.getByTestId('billing.webhook_status_filter').selectOption('processed');
    await expect(page.getByTestId('billing.empty')).toHaveText('No billing event.');
    expect(
      console.state.calls.some(
        (call) =>
          call.path === '/admin/v1/billing/webhooks' &&
          call.query.includes('provider=revenuecat') &&
          call.query.includes('status=processed'),
      ),
    ).toBe(true);
  });

  test('a failed signed event: replay with a reason, then it is received', async ({ page }) => {
    const { console } = await open(page, `/revenue/webhooks/${FAILED_HOOK}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Billing event');
    await expect(page.getByTestId('billing.webhook_error')).toHaveText('verify_timeout');
    await expect(page.getByRole('group', { name: 'Payload' })).toContainText('"email": "***"');
    await expect(page.getByRole('group', { name: 'Processing log' })).toContainText(
      'verify_timeout',
    );

    await page.getByTestId('billing.replay').click();
    await expect(page.getByTestId('billing.ops_dialog')).toContainText(
      'replaying it twice changes nothing the second time',
    );
    await confirmWith(page, 'Provider timed out; retry now');
    await expect(page.getByText('The event is queued to be applied again.')).toBeVisible();
    await expect(page.getByTestId('billing.webhook_status')).toHaveText('received');
    await expect(page.getByTestId('billing.replay')).toHaveCount(0);
    expect(console.sent(`POST /admin/v1/billing/webhooks/${FAILED_HOOK}/replay`)).toEqual([
      { reason: 'Provider timed out; retry now' },
    ]);
    expect(console.keys(`POST /admin/v1/billing/webhooks/${FAILED_HOOK}/replay`)[0]).toBeTruthy();
  });

  test('no replay for an unsigned or processed event, nor without the permission', async ({
    page,
  }) => {
    await open(page, `/revenue/webhooks/${UNSIGNED_HOOK}`);
    await expect(page.getByTestId('billing.webhook_error')).toHaveText(
      'bad_signature · will not pass on a retry',
    );
    await expect(page.getByTestId('billing.replay')).toHaveCount(0);
    await expect(page.getByTestId('billing.replay_unsigned')).toBeVisible();

    await page.goto(`/revenue/webhooks/${DONE_HOOK}`);
    await expect(page.getByTestId('billing.webhook_status')).toHaveText('processed');
    await expect(page.getByTestId('billing.replay')).toHaveCount(0);
    await expect(page.getByRole('group', { name: 'Processing log' })).toHaveCount(0);
    await expect(page.getByText('No attempt recorded.')).toBeVisible();
  });

  test('replay needs billing.webhooks_replay', async ({ page }) => {
    await open(page, `/revenue/webhooks/${FAILED_HOOK}`, { permissions: READ });
    await expect(page.getByTestId('billing.webhook_status')).toHaveText('failed');
    await expect(page.getByTestId('billing.replay')).toHaveCount(0);
  });

  test('an unknown event or a malformed id: not found', async ({ page }) => {
    await open(page, `/revenue/webhooks/${MISSING}`);
    await expect(page.getByTestId('billing.not_found')).toBeVisible();
    await page.goto('/revenue/webhooks/not-an-id');
    await expect(page.getByTestId('billing.not_found')).toBeVisible();
  });

  test('reconciliation: the run, its counts, and its differences', async ({ page }) => {
    await open(page, '/revenue/reconciliation');
    const table = page.getByTestId('billing.reconciliation_table');
    await expect(table.getByTestId('billing.matched')).toHaveText('41');
    await expect(table.getByTestId('billing.missing_ours')).toHaveText('1');
    await expect(table.getByTestId('billing.amount_mismatch')).toHaveText('1');
    await table.getByTestId('billing.open').click();
    await expect(page).toHaveURL(new RegExp(`/revenue/reconciliation/${RUN}$`));
    await expect(page.getByTestId('billing.run_summary')).toContainText('41 matched.');
    const differences = page.getByTestId('billing.differences_table');
    await expect(differences.getByText('Not in our ledger')).toBeVisible();
    await expect(differences.getByTestId('billing.item_note')).toContainText(
      'Rounded by the provider',
    );
    // Only the open difference can be explained.
    await expect(differences.getByTestId('billing.explain')).toHaveCount(1);
  });

  test('mark explained: a note and a reason, then the note shows', async ({ page }) => {
    const { console } = await open(page, `/revenue/reconciliation/${RUN}`);
    await page.getByTestId('billing.explain').click();
    // The note is required.
    await confirmWith(page, 'Checked with Flutterwave support', '');
    await expect(page.getByText('Write what was found (1 to 2,000 characters).')).toBeVisible();
    expect(
      console.sent(`POST /admin/v1/billing/reconciliation/items/${OPEN_ITEM}/explain`),
    ).toEqual([]);

    await page.getByTestId('billing.ops_note').fill('Test charge refunded the same day');
    await page.getByTestId('billing.ops_confirm').click();
    await expect(page.getByText('The difference is marked explained.')).toBeVisible();
    await expect(page.getByTestId('billing.explain')).toHaveCount(0);
    await expect(page.getByTestId('billing.item_note').first()).toContainText(
      'Test charge refunded the same day',
    );
    expect(
      console.sent(`POST /admin/v1/billing/reconciliation/items/${OPEN_ITEM}/explain`),
    ).toEqual([
      { reason: 'Checked with Flutterwave support', note: 'Test charge refunded the same day' },
    ]);
  });

  test('mark explained needs billing.reconcile', async ({ page }) => {
    await open(page, `/revenue/reconciliation/${RUN}`, { permissions: READ });
    await expect(page.getByTestId('billing.differences_table')).toBeVisible();
    await expect(page.getByTestId('billing.explain')).toHaveCount(0);
  });

  test('the ledger tabs reach the operations pages', async ({ page }) => {
    await open(page, '/revenue/drift');
    for (const name of ['Webhooks', 'Reconciliation', 'Drift']) {
      await page.getByRole('link', { name, exact: true }).first().click();
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(name);
    }
  });

  for (const path of [
    '/revenue/drift',
    '/revenue/webhooks',
    `/revenue/webhooks/${FAILED_HOOK}`,
    '/revenue/reconciliation',
    `/revenue/reconciliation/${RUN}`,
  ]) {
    test(`${path} has no accessibility violations`, async ({ page }) => {
      await open(page, path);
      expect(await violations(page)).toEqual([]);
    });
  }
});
