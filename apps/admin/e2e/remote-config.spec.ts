import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import { GOOD_CODE, fakeConsoleApi, type FakeState } from './support/console-api';
import {
  answerAdmins,
  answerRemote,
  remoteAudit,
  remoteEtag,
  REMOTE_ACCEPTED,
} from './support/config';
import { fontsReady } from './support/fonts';
import { mockSystem } from './support/shell';

// Admin spec A31 `/platform/remote-config` (MOD-02-ADM-01b), board A31c: the key list and the
// editor of the key chosen. A change is the value only, checked before it is sent, and is a
// request a second admin approves (202) under the key's own permission. The fake answers as the
// API does (`support/config.ts`).
const ALL = ['config.remote', 'admins.read', 'approvals.read', 'audit.read'];

/** The page, the fake API, and the fake's keys (a test may change one behind the page). */
const openWithKeys = async (
  page: Page,
  path: string,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  options: Parameters<typeof answerRemote>[1] = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: ALL, ...initial });
  const fake = answerRemote(console, options);
  answerAdmins(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return { console, fake };
};
const open = async (...args: Parameters<typeof openWithKeys>) =>
  (await openWithKeys(...args)).console;
const editor = (page: Page) => page.getByTestId('remote.editor');
const REASON = 'Members in traffic need longer to reply.';

test.describe('remote config (A31c)', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('lists the keys a page at a time, with values, units and who reads them', async ({
    page,
  }) => {
    await open(page, '/platform/remote-config');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Remote config');
    await expect(page.getByTestId('remote.open')).toHaveText([
      'app.recommended_update_snooze_days',
      'checkin.response_minutes',
      'discovery.scarcity_threshold',
    ]);
    const table = page.getByTestId('remote.table');
    await expect(table.locator('tbody tr').nth(1)).toContainText('15 minutes');
    // The request waiting on a key: a row badge and a notice above (GAP-MOD02-48's rule).
    await expect(table.locator('tbody tr').nth(2)).toContainText('Approval pending');
    await expect(page.getByTestId('flags.pending')).toContainText('Sent by Femi Admin');
    await table.getByRole('button', { name: 'Next' }).click();
    await expect(page.getByTestId('remote.open')).toHaveText([
      'notifications.quiet_start',
      'admin.session_idle_minutes',
    ]);
    await expect(table.locator('tbody tr').first()).toContainText('"23:00"');
    await expect(table.locator('tbody tr').nth(1)).toContainText('No');
  });

  test('sends a new value with the version read, as a request for approval', async ({ page }) => {
    const console = await open(page, '/platform/remote-config?key=checkin.response_minutes');
    await expect(editor(page).getByRole('heading', { level: 2 }).first()).toHaveText(
      'checkin.response_minutes',
    );
    await expect(editor(page)).toContainText('A whole number. From 5 to 60. In minutes.');
    await expect(editor(page)).toContainText('Version 1 is live.');
    await editor(page).getByLabel('Value (JSON)').fill('20');
    await editor(page).getByLabel('Reason').fill(REASON);
    await editor(page).getByRole('button', { name: 'Send for approval' }).click();
    await expect(page.getByTestId('rbac.sent')).toContainText(REMOTE_ACCEPTED.slice(-4));
    expect(console.sent('PUT /admin/v1/config/remote/{key}')).toEqual([
      { value: 20, reason: REASON },
    ]);
    const put = console.state.calls.filter((call) => call.method === 'PUT');
    expect(put.map((call) => call.ifMatch)).toEqual([remoteEtag('checkin.response_minutes')]);
  });

  test('"Compare versions" shows the live value against the draft', async ({ page }) => {
    await open(page, '/platform/remote-config?key=checkin.response_minutes');
    await editor(page).getByLabel('Value (JSON)').fill('20');
    await page.getByTestId('remote.view').getByRole('button', { name: 'Compare versions' }).click();
    const diff = editor(page).getByRole('table', { name: /Version 1 \(live\) against your draft/ });
    await expect(diff).toContainText('15');
    await expect(diff).toContainText('20');
    await page.getByTestId('remote.view').getByRole('button', { name: 'Editor' }).click();
    await expect(editor(page).getByLabel('Value (JSON)')).toHaveValue('20');
  });

  test('refuses a value of the wrong type, out of range or unchanged, before any request', async ({
    page,
  }) => {
    const console = await open(page, '/platform/remote-config?key=checkin.response_minutes');
    const value = editor(page).getByLabel('Value (JSON)');
    const send = editor(page).getByRole('button', { name: 'Send for approval' });
    await editor(page).getByLabel('Reason').fill(REASON);
    for (const [typed, error] of [
      ['twenty', 'Enter valid JSON'],
      ['"20"', 'Enter a whole number.'],
      ['61', 'Enter a value inside the range shown.'],
      ['15', 'Change the value before you send it.'],
    ] as const) {
      await value.fill(typed);
      await send.click();
      await expect(page.getByTestId('rbac.error-summary')).toContainText(error);
    }
    expect(console.sent('PUT /admin/v1/config/remote/{key}')).toEqual([]);
  });

  test('a key changed since it was read is refused, not overwritten', async ({ page }) => {
    const console = await open(page, '/platform/remote-config?key=checkin.response_minutes');
    // Another admin's change moves the version: the fake now wants a different If-Match.
    console.answer('PUT /admin/v1/config/remote/{key}', () => ({
      status: 412,
      json: {
        type: 'about:blank',
        title: 'Precondition failed',
        status: 412,
        reason: 'precondition_failed',
      },
    }));
    await editor(page).getByLabel('Value (JSON)').fill('20');
    await editor(page).getByLabel('Reason').fill(REASON);
    await editor(page).getByRole('button', { name: 'Send for approval' }).click();
    // P-1016 (A9): said in the editor, which keeps what was typed, rather than in a toast.
    await expect(page.getByTestId('remote.stale')).toContainText('Someone else changed this key');
    await expect(page.getByTestId('remote.send')).toBeDisabled();
  });

  test('P-1016: A9 a 412 keeps what was typed and blocks Send; "Load the latest" starts from the newest value, reason kept', async ({
    page,
  }) => {
    const { console, fake } = await openWithKeys(
      page,
      '/platform/remote-config?key=checkin.response_minutes',
    );
    const value = editor(page).getByLabel('Value (JSON)');
    await value.fill('20');
    await editor(page).getByLabel('Reason').fill(REASON);
    // Another admin's change lands after this page read the key.
    const newer = fake.changeBehind('checkin.response_minutes', 25);
    await page.getByTestId('remote.send').click();
    const stale = page.getByTestId('remote.stale');
    await expect(stale).toContainText('Someone else changed this key');
    await expect(page.getByTestId('remote.send')).toBeDisabled();
    await expect(value).toHaveValue('20');
    await expect(editor(page).getByLabel('Reason')).toHaveValue(REASON);
    await expect(page.getByTestId('rbac.sent')).toHaveCount(0);

    await page.getByTestId('remote.reload').click();
    await expect(stale).toHaveCount(0);
    await expect(value).toHaveValue('25');
    await expect(editor(page).getByLabel('Reason')).toHaveValue(REASON);
    await expect(page.getByTestId('remote.send')).toBeEnabled();
    await value.fill('20');
    await page.getByTestId('remote.send').click();
    await expect(page.getByTestId('rbac.sent')).toContainText(REMOTE_ACCEPTED.slice(-4));
    const put = console.state.calls.filter((call) => call.method === 'PUT');
    expect(put.map((call) => call.ifMatch)).toEqual([
      remoteEtag('checkin.response_minutes'),
      newer,
    ]);
  });

  test('P-1016: A9 a newer read of the key shows the notice instead of being used silently', async ({
    page,
  }) => {
    const { console, fake } = await openWithKeys(
      page,
      '/platform/remote-config?key=checkin.response_minutes',
    );
    const value = editor(page).getByLabel('Value (JSON)');
    await value.fill('20');
    await editor(page).getByLabel('Reason').fill(REASON);
    await console.settled();
    const reads = () =>
      console.state.calls.filter(
        (call) =>
          call.method === 'GET' && call.path === '/admin/v1/config/remote/checkin.response_minutes',
      ).length;
    const before = reads();
    fake.changeBehind('checkin.response_minutes', 25);
    // The tab comes back into view: the key is read again, at its newer version.
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    await expect.poll(reads).toBeGreaterThan(before);
    await expect(page.getByTestId('remote.stale')).toContainText('Someone else changed this key');
    await expect(page.getByTestId('remote.send')).toBeDisabled();
    await expect(value).toHaveValue('20');
    expect(console.sent('PUT /admin/v1/config/remote/{key}')).toEqual([]);
  });

  test('asks "Confirm it\'s you" when the API wants a fresh check, then sends the same request again', async ({
    page,
  }) => {
    const console = await open(page, '/platform/remote-config?key=checkin.response_minutes');
    console.state.recentlyVerified = false;
    await editor(page).getByLabel('Value (JSON)').fill('20');
    await editor(page).getByLabel('Reason').fill(REASON);
    await editor(page).getByRole('button', { name: 'Send for approval' }).click();
    await expect(page.getByTestId('step-up')).toContainText('change a remote-config value');
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    // The first try was refused for the check; the retry is the same request, same key.
    const tries = console.state.calls.filter((call) => call.method === 'PUT');
    expect(tries).toHaveLength(2);
    expect(new Set(tries.map((call) => call.idempotencyKey)).size).toBe(1);
    expect(console.sent('POST /admin/v1/auth/step-up')).toHaveLength(1);
  });

  test('a key under another permission is shown, not editable (rule 6)', async ({ page }) => {
    await open(page, '/platform/remote-config?key=admin.session_idle_minutes');
    await expect(editor(page)).toContainText(
      'This key is changed with the permission admin.security.manage, which you do not have.',
    );
    await expect(editor(page).getByLabel('Value (JSON)')).toHaveCount(0);
  });

  test('history from the audit log for audit.read only, each linked to its entry (GAP-MOD02-54)', async ({
    page,
  }) => {
    await open(
      page,
      '/platform/remote-config?key=checkin.response_minutes',
      {},
      { history: [remoteAudit()] },
    );
    const history = page.getByTestId('remote.history');
    await expect(history.getByRole('link')).toHaveAttribute('href', /\/access\/audit\/.+\/52$/);
    await page.goto('about:blank');
    await open(page, '/platform/remote-config?key=checkin.response_minutes', {
      permissions: ['config.remote'],
    });
    await expect(editor(page).getByLabel('Value (JSON)')).toBeVisible();
    await expect(page.getByTestId('remote.history')).toHaveCount(0);
  });

  test('has no axe violations in light and dark, list and editor', async ({ page }) => {
    await open(page, '/platform/remote-config?key=checkin.response_minutes');
    expect(await violations(page)).toEqual([]);
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    expect(await violations(page)).toEqual([]);
  });
});

test.describe('remote config on a smaller screen', () => {
  test.use({ viewport: { width: 800, height: 900 } });

  test('lists the keys read-only and says editing needs a wider screen', async ({ page }) => {
    await open(page, '/platform/remote-config?key=checkin.response_minutes');
    await expect(page.getByTestId('remote.table')).toBeVisible();
    await expect(page.getByTestId('remote.open')).toHaveCount(0);
    await expect(page.getByTestId('remote.editor')).toHaveCount(0);
    await expect(
      page.getByText('Changing a value needs a screen at least 1024 px wide.'),
    ).toBeVisible();
  });
});
