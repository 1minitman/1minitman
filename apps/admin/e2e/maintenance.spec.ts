import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import {
  GOOD_CODE,
  fakeConsoleApi,
  problem,
  type FakeConsole,
  type FakeState,
} from './support/console-api';
import {
  answerAdmins,
  answerMaintenance,
  LIVE_APPROVAL_ID,
  LIVE_WINDOW_ID,
  MAINTENANCE_ACCEPTED,
  MAINTENANCE_REQUEST_ID,
  maintenanceRequest,
  maintenanceWindows,
} from './support/config';
import { fontsReady } from './support/fonts';
import { mockSystem } from './support/shell';

// Admin spec A31 `/platform/maintenance` (MOD-02-ADM-01c), board A31e, and the console header's
// "Maintenance live" banner. Scheduling is a request (202) and the window lives only in it until
// approved; ending a window is at once (200). The fake answers as the API does
// (`support/config.ts`).
const ALL = ['config.maintenance', 'admins.read', 'approvals.read', 'i18n.manage'];
const REASON = 'Database upgrade before public launch.';

const open = async (
  page: Page,
  path = '/platform/maintenance',
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  options: Parameters<typeof answerMaintenance>[1] = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: ALL, ...initial });
  answerMaintenance(console, options);
  answerAdmins(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};
/** Reads of the windows (`['maintenance', 'list']`), which only a `['maintenance']` refresh asks. */
const maintenanceReads = (console: FakeConsole) =>
  console.state.calls.filter(
    (call) => call.method === 'GET' && call.path === '/admin/v1/config/maintenance',
  ).length;
const form = (page: Page) => page.getByTestId('maintenance.form');
const dialog = (page: Page) => page.getByRole('alertdialog');

test.describe('maintenance (A31e)', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('shows the live window, the request waiting, and every window', async ({ page }) => {
    await open(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Maintenance');
    const live = page.getByTestId('maintenance.open');
    await expect(live).toContainText('Live since');
    // GAP-MOD02-58: the approver named with approvals.read, the request linked.
    await expect(page.getByTestId('maintenance.approved-by')).toContainText(
      `Approved by Femi Admin · …${LIVE_APPROVAL_ID.slice(-4)}.`,
    );
    await expect(live).toContainText('Ending early needs no approval.');
    const waiting = page.getByTestId('maintenance.pending');
    await expect(waiting).toContainText('Maintenance waiting for approval');
    await expect(waiting).toContainText(
      `Sent by Kemi Admin · ID …${MAINTENANCE_REQUEST_ID.slice(-4)}`,
    );
    await expect(waiting).toContainText('Maintenance · read-only on iOS, Android, Website');
    await expect(waiting).toContainText('It won’t start unless approved before');
    const rows = page.getByTestId('maintenance.windows').locator('tbody tr');
    await expect(rows).toHaveCount(3);
    // GAP-MOD02-55: the kind and message key, not a name.
    await expect(rows.nth(0)).toContainText('Maintenance · read-only');
    await expect(rows.nth(0)).toContainText('maint.web_reindex');
    await expect(rows.nth(0)).toContainText('Live');
    await expect(rows.nth(1)).toContainText('Ended early');
    await expect(rows.nth(2)).toContainText('Ended');
    await expect(rows.nth(1)).toContainText('Femi Admin');
  });

  test('without approvals.read the approval is its short id alone', async ({ page }) => {
    await open(page, '/platform/maintenance', {
      permissions: ['config.maintenance'],
    });
    const approved = page.getByTestId('maintenance.approved-by');
    await expect(approved).toHaveText(`Approved · …${LIVE_APPROVAL_ID.slice(-4)}.`);
    await expect(approved.getByRole('link')).toHaveAttribute(
      'href',
      `/access/approvals/${LIVE_APPROVAL_ID}`,
    );
  });

  test('schedules a window as a request, with the banner preview in each language', async ({
    page,
  }) => {
    const console = await open(page, '/platform/maintenance', {}, { requests: [] });
    await form(page).getByTestId('maintenance.read-only').check();
    await form(page).getByLabel('Starts').fill('2027-01-11T23:00');
    await form(page).getByLabel('Ends').fill('2027-01-12T00:30');
    await form(page).getByLabel('Banner text').fill('maint.db_upgrade');
    // GAP-MOD02-56: the published languages and the text, as the apps and website show it.
    await expect(page.getByTestId('maintenance.ready')).toHaveText('Published in: en, pcm');
    await expect(page.getByTestId('maintenance.preview')).toContainText(
      'We are upgrading. Back by 00:30.',
    );
    await page.getByTestId('maintenance.locale').getByRole('button', { name: 'pcm' }).click();
    await expect(page.getByTestId('maintenance.preview')).toContainText('We dey upgrade.');
    await form(page).getByLabel('Reason').fill(REASON);
    await form(page).getByRole('button', { name: 'Send for approval' }).click();
    await expect(page.getByTestId('rbac.sent')).toContainText(MAINTENANCE_ACCEPTED.slice(-4));
    expect(console.sent('POST /admin/v1/config/maintenance')).toEqual([
      {
        kind: 'maintenance',
        platforms: ['ios', 'android', 'web'],
        starts_at: new Date('2027-01-11T23:00').toISOString(),
        ends_at: new Date('2027-01-12T00:30').toISOString(),
        message_key: 'maint.db_upgrade',
        read_only: true,
        reason: REASON,
      },
    ]);
  });

  test('without translation access the preview says so', async ({ page }) => {
    await open(page, '/platform/maintenance', { permissions: ['config.maintenance'] });
    await form(page).getByLabel('Banner text').fill('maint.db_upgrade');
    await expect(form(page)).toContainText('The banner preview needs translation access.');
    await expect(page.getByTestId('maintenance.preview')).toHaveCount(0);
  });

  test('refuses an end before the start, no place and a bad key, before any request', async ({
    page,
  }) => {
    const console = await open(page);
    for (const where of ['ios', 'android', 'web']) {
      await form(page).getByTestId(`maintenance.where.${where}`).uncheck();
    }
    await form(page).getByLabel('Starts').fill('2027-01-11T23:00');
    await form(page).getByLabel('Ends').fill('2027-01-11T22:00');
    await form(page).getByLabel('Banner text').fill('Maint Banner');
    await form(page).getByLabel('Reason').fill(REASON);
    await form(page).getByRole('button', { name: 'Send for approval' }).click();
    const summary = page.getByTestId('rbac.error-summary');
    await expect(summary).toContainText('Choose at least one place.');
    await expect(summary).toContainText('The end must be after the start.');
    await expect(summary).toContainText('Enter a translation key');
    expect(console.sent('POST /admin/v1/config/maintenance')).toEqual([]);
  });

  test('P-1021: X8 (d) a field the API refuses is said under it, and the form keeps what was typed', async ({
    page,
  }) => {
    const console = await open(page, '/platform/maintenance', {}, { requests: [] });
    console.answer('POST /admin/v1/config/maintenance', () =>
      problem(422, 'validation', {
        errors: [{ path: 'message_key', code: 'not_allowed', message: 'English' }],
      }),
    );
    await form(page).getByLabel('Starts').fill('2027-01-11T23:00');
    await form(page).getByLabel('Banner text').fill('maint.db_upgrade');
    await form(page).getByLabel('Reason').fill(REASON);
    await form(page).getByRole('button', { name: 'Send for approval' }).click();
    await expect(form(page).getByLabel('Banner text')).toHaveAccessibleDescription(
      /That choice for Banner text isn.t available\. Pick another\./,
    );
    await expect(page.getByTestId('rbac.error-summary')).toContainText('Banner text');
    await expect(form(page).getByLabel('Banner text')).toHaveValue('maint.db_upgrade');
    await expect(form(page).getByLabel('Reason')).toHaveValue(REASON);
    await expect(page.getByTestId('rbac.sent')).toHaveCount(0);
  });

  test('ends the live window now with a reason, after "Confirm it\'s you"', async ({ page }) => {
    const console = await open(page);
    console.state.recentlyVerified = false;
    await page.getByTestId('maintenance.end').click();
    await expect(dialog(page)).toContainText('End maintenance now?');
    await expect(dialog(page)).toContainText(
      'The website leaves read-only mode within a minute and the banner goes away.',
    );
    await dialog(page).getByLabel('Reason').fill('Rebuild finished; checks passed.');
    await dialog(page).getByRole('button', { name: 'End maintenance' }).click();
    await expect(page.getByTestId('step-up')).toContainText('end maintenance');
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();
    await expect(
      page.getByText('Maintenance ended · website back to normal within a minute · logged'),
    ).toBeVisible();
    const tries = console.state.calls.filter((call) => call.path.endsWith('/cancel'));
    expect(tries.every((call) => call.path.includes(LIVE_WINDOW_ID))).toBe(true);
    expect(new Set(tries.map((call) => call.idempotencyKey)).size).toBe(1);
    expect(console.sent('POST /admin/v1/config/maintenance/{id}/cancel').at(-1)).toEqual({
      reason: 'Rebuild finished; checks passed.',
    });
  });

  test('its sender cancels a request waiting', async ({ page }) => {
    const console = await open(page);
    await page.getByTestId('maintenance.cancel-request').click();
    await expect
      .poll(() => console.sent('POST /admin/v1/approvals/{approval_id}/cancel').length)
      .toBe(1);
  });

  test('P-1016: A7 cancelling a request reads the maintenance windows and requests again', async ({
    page,
  }) => {
    const console = await open(page);
    await expect(page.getByTestId('maintenance.cancel-request')).toBeVisible();
    await console.settled();
    const before = maintenanceReads(console);
    await page.getByTestId('maintenance.cancel-request').click();
    await expect
      .poll(() => console.sent('POST /admin/v1/approvals/{approval_id}/cancel').length)
      .toBe(1);
    await expect.poll(() => maintenanceReads(console)).toBeGreaterThan(before);
  });

  test('P-1016: A7 a cancel refused as not_pending says so, and reads the windows again', async ({
    page,
  }) => {
    const console = await open(page);
    console.answer('POST /admin/v1/approvals/{approval_id}/cancel', () =>
      problem(409, 'not_pending'),
    );
    await expect(page.getByTestId('maintenance.cancel-request')).toBeVisible();
    await console.settled();
    const before = maintenanceReads(console);
    await page.getByTestId('maintenance.cancel-request').click();
    await expect(
      page.getByText("That's no longer waiting for an answer. Refresh to see where it stands now."),
    ).toBeVisible();
    await expect.poll(() => maintenanceReads(console)).toBeGreaterThan(before);
    expect(console.sent('POST /admin/v1/approvals/{approval_id}/cancel')).toHaveLength(1);
  });

  test('another admin’s request shows no "Cancel request"', async ({ page }) => {
    await open(
      page,
      '/platform/maintenance',
      {},
      {
        requests: [maintenanceRequest({ requested_by: '00000000-0000-4000-8000-0000000000f2' })],
      },
    );
    await expect(page.getByTestId('maintenance.pending')).toBeVisible();
    await expect(page.getByTestId('maintenance.cancel-request')).toHaveCount(0);
  });

  test('has no axe violations in light and dark, page and end dialog', async ({ page }) => {
    await open(page);
    expect(await violations(page)).toEqual([]);
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    expect(await violations(page)).toEqual([]);
    await page.getByTestId('maintenance.end').click();
    await expect(dialog(page)).toBeVisible();
    expect(await violations(page)).toEqual([]);
  });
});

test.describe('the header banner (GAP-MOD02-57)', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('names the live window on every page, and "End now" opens the end dialog', async ({
    page,
  }) => {
    await open(page, '/account/preferences');
    const banner = page.getByTestId('shell.maintenance');
    await expect(banner).toContainText('Maintenance live on Website until');
    await expect(banner).toContainText('· read-only mode');
    await page.getByTestId('shell.maintenance.end').click();
    await expect(page).toHaveURL(/\/platform\/maintenance\?end=/);
    await expect(dialog(page)).toContainText('End maintenance now?');
    await dialog(page).getByRole('button', { name: 'Keep it on' }).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/platform\/maintenance$/);
  });

  test('no banner without a live window, or without config.maintenance', async ({ page }) => {
    await open(
      page,
      '/account/preferences',
      {},
      {
        windows: maintenanceWindows({ is_active: false, cancelled_at: new Date().toISOString() }),
      },
    );
    await expect(page.getByTestId('shell.maintenance')).toHaveCount(0);
    await page.goto('about:blank');
    const console = await open(page, '/account/preferences', { permissions: ['admins.read'] });
    await expect(page.getByTestId('shell.maintenance')).toHaveCount(0);
    expect(console.sent('GET /admin/v1/config/maintenance')).toEqual([]);
    expect(console.sent('GET /admin/v1/config/maintenance/live')).toEqual([]);
  });

  test('P-1015: the banner holds when the fresh check has lapsed: it reads the session-only live read', async ({
    page,
  }) => {
    const console = await open(page, '/account/preferences', { recentlyVerified: false });
    const banner = page.getByTestId('shell.maintenance');
    await expect(banner).toContainText('Maintenance live on Website until');
    await expect(banner).toContainText('· read-only mode');
    // No step-up is asked for by a background read, and the list (which needs one) is not read.
    await expect(page.getByTestId('step-up')).toHaveCount(0);
    expect(console.sent('GET /admin/v1/config/maintenance')).toEqual([]);
  });
});

test.describe('maintenance on a tablet', () => {
  test.use({ viewport: { width: 800, height: 900 } });

  test('can end a window but not schedule one (Q17)', async ({ page }) => {
    await open(page);
    await expect(page.getByTestId('maintenance.form')).toHaveCount(0);
    await expect(page.getByTestId('maintenance.end')).toBeVisible();
    await expect(
      page.getByText(/Scheduling maintenance needs a screen at least 1024 px/),
    ).toBeVisible();
  });
});
