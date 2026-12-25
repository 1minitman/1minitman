import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import { STORE_SUB, WEB_SUB } from './support/billing';
import { ADMIN_PAUSED, SUSPENDED, answerSubscriptionActions } from './support/billing-actions';
import { fakeConsoleApi, problem, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { mockSystem } from './support/shell';

// Admin spec A19's actions on a web subscription (MOD-10-ADM-01, P-0912; TRX-687): cancel at the
// period end, resume, pause, unpause (an admin's pause only) and a downgrade to a lower plan by the
// API's rank. Each takes a typed reason and sends an Idempotency-Key; the API answers 202, so the
// page says it is sent and reads again. The dialog tells staff the member is not told
// (GAP-MOD10-103). A store-billed plan, or an admin without `billing.subscriptions`, sees none.

const READ = ['billing.read', 'users.read'];
const MANAGE = [...READ, 'billing.subscriptions'];
const base = '/admin/v1/billing/subscriptions';

const open = async (page: Page, id: string, initial: Partial<Omit<FakeState, 'calls'>> = {}) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: MANAGE, ...initial });
  const fake = answerSubscriptionActions(console);
  await page.goto(`/revenue/subscriptions/${id}`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return { console, ...fake };
};

const confirmWith = async (page: Page, reason: string) => {
  const dialog = page.getByTestId('billing.sub_dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByTestId('billing.sub_reason').fill(reason);
  await dialog.getByTestId('billing.sub_confirm').click();
};

const actions = (page: Page) => page.getByTestId('billing.sub_actions').getByRole('button');

test.describe('the A19 subscription actions (P-0912)', () => {
  test('a live web Gold plan: cancel at period end with a reason, then resume', async ({
    page,
  }) => {
    const { console } = await open(page, WEB_SUB);
    await expect(actions(page)).toHaveText(['Cancel at period end', 'Pause', 'Downgrade']);

    await page.getByTestId('billing.sub_cancel').click();
    const dialog = page.getByTestId('billing.sub_dialog');
    await expect(dialog).toContainText('The plan ends at the period end.');
    await expect(dialog.getByTestId('billing.sub_not_told')).toHaveText(
      "The member isn't told about this yet. Tell them yourself if they need to know.",
    );
    expect(await violations(page)).toEqual([]);
    // A reason too short is refused in the dialog, and nothing is sent.
    await confirmWith(page, 'no');
    await expect(page.getByText('Write a reason (5 to 2,000 characters).')).toBeVisible();
    expect(console.sent(`POST ${base}/${WEB_SUB}/cancel`)).toEqual([]);

    await confirmWith(page, 'Member asked support to stop renewals');
    await expect(page.getByText('Sent. It applies once billing syncs.')).toBeVisible();
    await expect(dialog).toHaveCount(0);
    expect(console.sent(`POST ${base}/${WEB_SUB}/cancel`)).toEqual([
      { reason: 'Member asked support to stop renewals' },
    ]);
    expect(console.keys(`POST ${base}/${WEB_SUB}/cancel`)[0]).toBeTruthy();
    // Read again: the cancel shows, and Resume is offered in its place.
    await expect(actions(page)).toHaveText(['Resume', 'Pause']);

    await page.getByTestId('billing.sub_resume').click();
    await confirmWith(page, 'Member changed their mind on the call');
    await expect(actions(page)).toHaveText(['Cancel at period end', 'Pause', 'Downgrade']);
    expect(console.sent(`POST ${base}/${WEB_SUB}/resume`)).toEqual([
      { reason: 'Member changed their mind on the call' },
    ]);
  });

  test('P-1014: a cancel that gets no answer stays open with its reason; sending again carries the same key', async ({
    page,
  }) => {
    const { console } = await open(page, WEB_SUB);
    const operation = `POST ${base}/${WEB_SUB}/cancel`;
    console.dropNext(operation);
    await page.getByTestId('billing.sub_cancel').click();
    await confirmWith(page, 'Member asked support to stop renewals');
    await expect(
      page.getByText('No answer came back, so it may or may not have gone through.', {
        exact: false,
      }),
    ).toBeVisible();
    const dialog = page.getByTestId('billing.sub_dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('billing.sub_reason')).toHaveValue(
      'Member asked support to stop renewals',
    );
    await dialog.getByTestId('billing.sub_confirm').click();
    await expect(page.getByText('Sent. It applies once billing syncs.')).toBeVisible();
    await expect(dialog).toHaveCount(0);
    const keys = console.keys(operation);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });

  test('downgrade: only the lower plans by rank, sent with the plan; then it is scheduled', async ({
    page,
  }) => {
    const { console } = await open(page, WEB_SUB);
    await page.getByTestId('billing.sub_change').click();
    const plan = page.getByTestId('billing.sub_plan');
    await expect(plan.locator('option')).toHaveText(['Premium']);
    await expect(page.getByTestId('billing.sub_dialog')).toContainText(
      "An upgrade is the member's to pay.",
    );
    await confirmWith(page, 'Member wants Premium from next month');
    await expect(page.getByTestId('billing.scheduled')).toContainText('Premium');
    expect(console.sent(`POST ${base}/${WEB_SUB}/change`)).toEqual([
      { reason: 'Member wants Premium from next month', plan: 'premium' },
    ]);
    // A scheduled downgrade can still become a cancel, or be undone.
    await expect(actions(page)).toHaveText(['Cancel at period end', 'Resume', 'Pause']);
  });

  test('pause, then unpause an admin’s pause; who paused it is said', async ({ page }) => {
    const { console } = await open(page, WEB_SUB);
    await page.getByTestId('billing.sub_pause').click();
    await expect(page.getByTestId('billing.sub_dialog')).toContainText(
      'Lost days are not credited.',
    );
    await confirmWith(page, 'Member travelling, billing paused');
    await expect(page.getByTestId('billing.paused_reason')).toHaveText(
      'An admin (unpause it here)',
    );
    await expect(actions(page)).toHaveText(['Unpause']);
    expect(console.sent(`POST ${base}/${WEB_SUB}/pause`)).toEqual([
      { reason: 'Member travelling, billing paused' },
    ]);

    await page.goto(`/revenue/subscriptions/${ADMIN_PAUSED}`);
    await expect(page.getByTestId('billing.paused_reason')).toHaveText(
      'An admin (unpause it here)',
    );
    await page.getByTestId('billing.sub_unpause').click();
    await confirmWith(page, 'Member is back, resume billing');
    await expect(page.getByText('Sent. It applies once billing syncs.')).toBeVisible();
    await expect(page.getByTestId('billing.paused_reason')).toHaveCount(0);
    expect(console.sent(`POST ${base}/${ADMIN_PAUSED}/unpause`)).toEqual([
      { reason: 'Member is back, resume billing' },
    ]);
  });

  test('a suspension’s pause: the reason said, and no Unpause', async ({ page }) => {
    await open(page, SUSPENDED);
    await expect(page.getByTestId('billing.paused_reason')).toHaveText(
      'A suspension (lifting the suspension resumes it)',
    );
    await expect(page.getByTestId('billing.sub_actions')).toHaveCount(0);
  });

  test('a refusal (409) says why, closes, and the page reads again', async ({ page }) => {
    const { console, web } = await open(page, WEB_SUB);
    await page.getByTestId('billing.sub_cancel').click();
    // Another admin cancelled meanwhile: the row moved under the open dialog.
    web.cancel_at_period_end = true;
    await confirmWith(page, 'Member asked support to stop renewals');
    await expect(
      page.getByText('That has already changed. Refresh to see where it stands now.'),
    ).toBeVisible();
    await expect(page.getByTestId('billing.sub_dialog')).toHaveCount(0);
    await expect(actions(page)).toHaveText(['Resume', 'Pause']);
    expect(console.sent(`POST ${base}/${WEB_SUB}/cancel`)).toHaveLength(1);
  });

  test('P-1021: X8 (e) a 422 keeps the downgrade dialog open with the reason and plan, each said', async ({
    page,
  }) => {
    const { console } = await open(page, WEB_SUB);
    console.answer(`POST ${base}/${WEB_SUB}/change`, () =>
      problem(422, 'validation', {
        errors: [
          { path: 'plan', code: 'not_allowed', message: 'English' },
          { path: 'reason', code: 'contact_details', message: 'English' },
        ],
      }),
    );
    await page.getByTestId('billing.sub_change').click();
    await confirmWith(page, 'Member wants Premium from next month');
    const dialog = page.getByTestId('billing.sub_dialog');
    await expect(dialog.getByTestId('billing.sub_plan')).toHaveAccessibleDescription(
      /That choice for New plan isn.t available\. Pick another\./,
    );
    await expect(dialog.getByTestId('billing.sub_reason')).toHaveAccessibleDescription(
      /Remove contact details from Reason\./,
    );
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('billing.sub_reason')).toHaveValue(
      'Member wants Premium from next month',
    );
    await expect(dialog.getByTestId('billing.sub_plan')).toHaveValue('premium');
  });

  test('no actions for a store-billed plan', async ({ page }) => {
    await open(page, STORE_SUB);
    await expect(page.getByTestId('billing.store_managed')).toBeVisible();
    await expect(page.getByTestId('billing.sub_actions')).toHaveCount(0);
  });

  test('no actions without billing.subscriptions', async ({ page }) => {
    const reader = await open(page, WEB_SUB, { permissions: READ });
    await expect(page.getByTestId('billing.plan')).toHaveText('Gold');
    await expect(page.getByTestId('billing.sub_actions')).toHaveCount(0);
    // Without the right the plans are not even read.
    expect(reader.console.state.calls.some((call) => call.path === '/admin/v1/plans')).toBe(false);
  });
});
