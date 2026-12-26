import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import { GOOD_CODE, fakeConsoleApi, type FakeState } from './support/console-api';
import { answerAdmins } from './support/config';
import { fontsReady } from './support/fonts';
import {
  RATE_LIMIT_ACCEPTED,
  RATE_LIMIT_APPROVAL,
  RATE_LIMIT_REQUEST_ID,
  answerRateLimits,
  rateLimitEtag,
} from './support/network';
import { mockSystem } from './support/shell';

// Admin spec A31 `/platform/rate-limits` (MOD-02-ADM-02a), board A31f. A change is a request a
// second admin approves (202), sent with the policy's `ETag` and behind "Confirm it's you". The
// fake answers as the API does (`support/network.ts`).
const ALL = ['security.rate_limits', 'admins.read', 'approvals.read'];
const REASON = 'Wrong-code tries followed the sends.';

const open = async (
  page: Page,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  options: Parameters<typeof answerRateLimits>[1] = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: ALL, ...initial });
  answerRateLimits(console, options);
  answerAdmins(console);
  await page.goto('/platform/rate-limits');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};
const editor = (page: Page) => page.getByTestId('rate-limits.editor');
const edit = async (page: Page, key: string) => {
  await page.getByRole('button', { name: `Edit ${key}` }).click();
  await expect(editor(page).getByLabel('Max requests')).toBeVisible();
};

test.describe('rate limits (A31f)', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('lists every policy in words, and the change waiting', async ({ page }) => {
    await open(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Rate limits');
    const table = page.getByTestId('rate-limits.table');
    await expect(table).toContainText('3 policies');
    await expect(table).toContainText('4 an hour');
    await expect(table).toContainText('3 per 10 min');
    await expect(table).toContainText('Account + IP');
    await expect(table).toContainText('Off');
    await expect(table).toContainText('POST /v1/test/send');
    // P-1056: what happens when the limiter is down, per policy.
    await expect(table).toContainText('If the limiter is down');
    const send = table.getByRole('row').filter({ hasText: 'otp.send.sms' });
    await expect(send).toContainText('Refuse requests');
    const verify = table.getByRole('row').filter({ hasText: 'otp.verify.sms' });
    await expect(verify).toContainText('Let requests through');
    const waiting = page.getByTestId('rate-limits.pending');
    await expect(waiting).toContainText('otp.verify.sms 3 per 10 min to 3 per 15 min');
    await expect(waiting).toContainText(`Sent by Femi Admin`);
    await expect(waiting).toContainText(`…${RATE_LIMIT_REQUEST_ID.slice(-4)}`);
    await expect(waiting.getByRole('link', { name: 'View request' })).toBeVisible();
  });

  test('sends only what changed, with the version, as a request', async ({ page }) => {
    const console = await open(page);
    await edit(page, 'otp.verify.sms');
    await expect(editor(page)).toContainText('Now 3');
    await expect(editor(page)).toContainText('Sliding window');
    await editor(page).getByLabel('Window (seconds)').fill('900');
    await expect(editor(page)).toContainText('15 min (now 10 min)');
    await editor(page).getByLabel('Reason').fill(REASON);
    await editor(page).getByRole('button', { name: 'Send for approval' }).click();
    await expect(page.getByTestId('rbac.sent')).toContainText(`…${RATE_LIMIT_ACCEPTED.slice(-4)}`);
    await expect(editor(page)).toHaveCount(0);
    const sent = console.state.calls.filter((call) => call.method === 'PATCH');
    expect(sent.map((call) => call.ifMatch)).toEqual([rateLimitEtag('otp.verify.sms')]);
    expect(sent[0]?.body).toEqual({ window_seconds: 900, reason: REASON });
  });

  test('an empty lockout sends none', async ({ page }) => {
    const console = await open(page);
    await edit(page, 'otp.verify.sms');
    await editor(page).getByLabel('Lockout (seconds)').fill('');
    await expect(editor(page)).toContainText('None (now 30 min)');
    await editor(page).getByLabel('Reason').fill(REASON);
    await editor(page).getByRole('button', { name: 'Send for approval' }).click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    const sent = console.state.calls.filter((call) => call.method === 'PATCH');
    expect(sent[0]?.body).toEqual({ lockout_seconds: null, reason: REASON });
  });

  test('refusing when the limiter is down is a request too (P-1056)', async ({ page }) => {
    const console = await open(page);
    await edit(page, 'otp.verify.sms');
    const ifDown = editor(page).getByLabel('If the limiter is down');
    await expect(ifDown).toHaveValue('allow');
    await expect(editor(page)).toContainText('Now Let requests through');
    await ifDown.selectOption({ label: 'Refuse requests' });
    await editor(page).getByLabel('Reason').fill(REASON);
    await editor(page).getByRole('button', { name: 'Send for approval' }).click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    const sent = console.state.calls.filter((call) => call.method === 'PATCH');
    expect(sent.map((call) => call.ifMatch)).toEqual([rateLimitEtag('otp.verify.sms')]);
    expect(sent[0]?.body).toEqual({ fail_closed: true, reason: REASON });
  });

  test('a policy that refuses when the limiter is down opens as such (P-1056)', async ({
    page,
  }) => {
    await open(page);
    await edit(page, 'otp.send.sms');
    await expect(editor(page).getByLabel('If the limiter is down')).toHaveValue('refuse');
    await expect(editor(page)).toContainText('Now Refuse requests');
  });

  test('says what to fix before sending anything', async ({ page }) => {
    const console = await open(page);
    await edit(page, 'otp.verify.sms');
    await editor(page).getByRole('button', { name: 'Send for approval' }).click();
    await expect(editor(page)).toContainText('Give a reason of 5 to 2,000 characters');
    await editor(page).getByLabel('Reason').fill(REASON);
    await expect(editor(page)).toContainText(
      'Change the limit, the window, the lockout or what happens if the limiter is down first',
    );
    await editor(page).getByLabel('Max requests').fill('0');
    await expect(editor(page)).toContainText(
      'Enter a whole number of requests from 1 to 1,000,000',
    );
    expect(console.state.calls.filter((call) => call.method === 'PATCH')).toHaveLength(0);
  });

  test('a policy changed meanwhile is refused, not overwritten (412)', async ({ page }) => {
    const console = await open(page);
    console.answer('PATCH /admin/v1/security/rate-limits/{key}', () => ({
      status: 412,
      json: {
        type: 'about:blank',
        title: 'Precondition failed',
        status: 412,
        reason: 'precondition_failed',
      },
    }));
    await edit(page, 'otp.verify.sms');
    await editor(page).getByLabel('Max requests').fill('5');
    await editor(page).getByLabel('Reason').fill(REASON);
    await editor(page).getByRole('button', { name: 'Send for approval' }).click();
    await expect(page.getByText('Someone changed this policy since you opened it.')).toBeVisible();
  });

  test('asks "Confirm it\'s you", then sends the same request again', async ({ page }) => {
    const console = await open(page);
    await edit(page, 'otp.verify.sms');
    console.state.recentlyVerified = false;
    await editor(page).getByLabel('Max requests').fill('5');
    await editor(page).getByLabel('Reason').fill(REASON);
    await editor(page).getByRole('button', { name: 'Send for approval' }).click();
    await expect(page.getByTestId('step-up')).toContainText('change a rate limit');
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    const tries = console.state.calls.filter((call) => call.method === 'PATCH');
    expect(tries).toHaveLength(2);
    expect(new Set(tries.map((call) => call.idempotencyKey)).size).toBe(1);
  });

  test('the last change links its request for approvals.read only (GAP-MOD02-64)', async ({
    page,
  }) => {
    await open(page);
    await edit(page, 'otp.send.sms');
    const last = page.getByTestId('rate-limits.last-change');
    await expect(last.getByRole('link')).toHaveAttribute(
      'href',
      `/access/approvals/${RATE_LIMIT_APPROVAL}`,
    );
    await page.goto('about:blank');
    await open(page, { permissions: ['security.rate_limits'] });
    await edit(page, 'otp.send.sms');
    await expect(page.getByTestId('rate-limits.last-change')).toContainText('Last changed');
    await expect(page.getByTestId('rate-limits.last-change').getByRole('link')).toHaveCount(0);
  });

  test('has no axe violations in light and dark, list and editor', async ({ page }) => {
    await open(page);
    expect(await violations(page)).toEqual([]);
    await edit(page, 'otp.verify.sms');
    expect(await violations(page)).toEqual([]);
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    expect(await violations(page)).toEqual([]);
  });
});

test.describe('rate limits on a smaller screen', () => {
  test.use({ viewport: { width: 800, height: 900 } });

  test('lists the policies read-only and says changing needs a larger screen', async ({ page }) => {
    await open(page);
    await expect(page.getByTestId('rate-limits.table')).toBeVisible();
    await expect(page.getByTestId('rate-limits.open')).toHaveCount(0);
    await expect(page.getByText('Changing a rate limit needs a larger screen.')).toBeVisible();
  });
});
