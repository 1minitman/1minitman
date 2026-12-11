import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import { GOOD_CODE, fakeConsoleApi, type FakeState } from './support/console-api';
import { answerAdmins } from './support/config';
import { fontsReady } from './support/fonts';
import { VENDOR_ACCEPTED, VENDOR_REQUEST_ID, answerVendors } from './support/ops';
import { mockSystem } from './support/shell';

// Admin spec A31 `/platform/vendors` (MOD-02-ADM-02b), board A31h. One card per vendor; the one
// action is asking for a secret rotation, a request a second admin approves (202), behind
// "Confirm it's you". The fake answers as the API does (`support/ops.ts`).
const ALL = ['config.vendors', 'admins.read', 'approvals.read'];
const REASON = 'Quarterly rotation.';

const open = async (
  page: Page,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  options: Parameters<typeof answerVendors>[1] = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: ALL, ...initial });
  answerVendors(console, options);
  answerAdmins(console);
  await page.goto('/platform/vendors');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};
const card = (page: Page, name: string) => page.getByRole('listitem', { name, exact: true });
const dialog = (page: Page) => page.getByTestId('vendors.dialog');

test.describe('vendors (A31h)', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('one card per vendor: health, settings and the secret without its name', async ({
    page,
  }) => {
    await open(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Vendors');
    const termii = card(page, 'Termii');
    await expect(termii).toContainText('Text message codes (first choice)');
    await expect(termii).toContainText('Healthy · 99.6% OK in 24 h · 1.8 s');
    await expect(termii).toContainText('sender_id');
    await expect(termii).toContainText('TestCo');
    await expect(termii).toContainText('Secret · version v3 · ends 7f2a · rotated');
    await expect(card(page, 'PostHog Cloud')).toContainText('Not monitored yet');
    await expect(card(page, 'PostHog Cloud')).toContainText('No secret stored');
    await expect(card(page, 'PostHog Cloud').getByTestId('vendors.rotate')).toHaveCount(0);
    await expect(card(page, 'Carrier check')).toContainText('Not connected at launch');
    // GAP-MOD02-81, -82: no test button and no settings editor.
    await expect(page.getByRole('button', { name: /^Test|Edit/ })).toHaveCount(0);
    // The rotation waiting for Twilio (the GAP-MOD02-48 rule).
    const waiting = page.getByTestId('vendors.pending');
    await expect(waiting).toContainText('Secret rotation · Twilio');
    await expect(waiting).toContainText(`…${VENDOR_REQUEST_ID.slice(-4)}`);
  });

  test('a failing vendor gets a banner with its 24-hour rate', async ({ page }) => {
    await open(page, {}, { termiiFailing: true });
    await expect(page.getByTestId('vendors.failing')).toContainText('Termii is failing.');
    await expect(page.getByTestId('vendors.failing')).toContainText('Only 38% of checks');
    await expect(card(page, 'Termii')).toContainText('Failing · 38% OK in 24 h');
  });

  test('asks for a rotation with a reason, behind "Confirm it\'s you"', async ({ page }) => {
    const console = await open(page);
    console.state.recentlyVerified = false;
    await card(page, 'Termii').getByRole('button', { name: 'Rotate secret for Termii' }).click();
    await expect(dialog(page)).toContainText('Rotate the Termii secret?');
    await expect(dialog(page)).toContainText('They change it outside the console');
    await dialog(page).getByRole('button', { name: 'Send for approval' }).click();
    await expect(dialog(page)).toContainText('Give a reason of 5 to 2,000 characters');
    await dialog(page).getByLabel('Reason').fill(REASON);
    await dialog(page).getByRole('button', { name: 'Send for approval' }).click();
    await expect(page.getByTestId('step-up')).toContainText('ask for a secret rotation');
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();
    await expect(page.getByTestId('rbac.sent')).toContainText(`…${VENDOR_ACCEPTED.slice(-4)}`);
    const tries = console.state.calls.filter((call) => call.path.endsWith('/rotate-secret'));
    expect(tries).toHaveLength(2);
    expect(new Set(tries.map((call) => call.idempotencyKey)).size).toBe(1);
    expect(tries[1]?.path).toContain('/termii/');
    expect(tries[1]?.body).toEqual({ reason: REASON });
  });

  test('has no axe violations in light and dark, page and dialog', async ({ page }) => {
    await open(page, {}, { termiiFailing: true });
    expect(await violations(page)).toEqual([]);
    await card(page, 'Termii').getByRole('button', { name: 'Rotate secret for Termii' }).click();
    await expect(dialog(page)).toBeVisible();
    expect(await violations(page)).toEqual([]);
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    expect(await violations(page)).toEqual([]);
  });
});

test.describe('vendors on a smaller screen', () => {
  test.use({ viewport: { width: 800, height: 900 } });

  test('shows the cards without rotation', async ({ page }) => {
    await open(page);
    await expect(card(page, 'Termii')).toBeVisible();
    await expect(page.getByTestId('vendors.rotate')).toHaveCount(0);
    await expect(
      page.getByText('Asking for a secret rotation needs a larger screen.'),
    ).toBeVisible();
  });
});
