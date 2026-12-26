import { expect, test, type Page } from '@playwright/test';
import {
  APPROVAL,
  MISSING_APPROVAL,
  answerApprovals,
  answerDecisions,
  approvals,
  type ApprovalFixture,
} from './support/approvals';
import { WIDTHS, violations } from './support/axe';
import {
  GOOD_CODE,
  OTHER_ADMIN_ID,
  fakeConsoleApi,
  problem,
  type FakeState,
} from './support/console-api';
import { fontsReady } from './support/fonts';
import { PENDING_ID, ROLE, answerRbac, requests } from './support/rbac';
import { mockSystem } from './support/shell';

// Admin spec A06: the approvals list and a request's page (MOD-01-ADM-04a), and deciding a
// request (MOD-01-ADM-04b).
// `/admin/v1` is answered by `support/console-api.ts` with the made-up requests of
// `support/approvals.ts`.
const ALL = ['roles.read', 'admins.read', 'approvals.read'];
/** An admin who may decide the role requests. */
const DECIDER = [...ALL, 'approvals.decide', 'roles.manage'];

const open = async (
  page: Page,
  path: string,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  options: {
    theme?: 'light' | 'dark';
    changed?: Record<string, Record<string, unknown>>;
    items?: ApprovalFixture[];
    refusals?: Record<string, { reason: string; permission: string | null }>;
  } = {},
) => {
  await page.addInitScript((value) => {
    if (value) localStorage.setItem('mm-theme', value);
  }, options.theme);
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: ALL, ...initial });
  answerRbac(console);
  const items = options.items ?? approvals();
  answerApprovals(console, {
    items,
    ...(options.changed ? { changed: options.changed } : {}),
    ...(options.refusals ? { refusals: options.refusals } : {}),
  });
  answerDecisions(console, items);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};
const listQueries = (console: Awaited<ReturnType<typeof open>>) =>
  console.state.calls
    .filter((call) => call.path === '/admin/v1/approvals')
    .map((call) => new URLSearchParams(call.query));

test.describe('sorts and filters (GAP-MOD01-45, GAP-MOD01-46)', () => {
  const last = (console: Awaited<ReturnType<typeof open>>) => listQueries(console).at(-1)!;

  test('oldest first by default; Requested and Expires sort from their headers', async ({
    page,
  }) => {
    const console = await open(page, '/access/approvals?tab=all');
    const table = page.getByTestId('approvals.table');
    await expect(table.locator('caption')).toHaveText('Approval requests, oldest first');
    expect(last(console).get('sort')).toBe('requested_at:asc');
    const times = () =>
      table.locator('tbody tr').evaluateAll((rows) => rows.map((row) => row.textContent ?? ''));
    expect((await times()).length).toBeGreaterThan(1);

    await table.getByRole('button', { name: /Expires/ }).click();
    await expect(page).toHaveURL(/sort=expires_at%3Aasc|sort=expires_at:asc/);
    await expect(table.locator('caption')).toHaveText('Approval requests, expiring soonest first');
    expect(last(console).get('sort')).toBe('expires_at:asc');
    await expect(table.getByRole('columnheader', { name: /Expires/ })).toHaveAttribute(
      'aria-sort',
      'ascending',
    );

    await table
      .getByRole('button', { name: /Requested/ })
      .first()
      .click();
    await expect(page).not.toHaveURL(/sort=/);
    expect(last(console).get('sort')).toBe('requested_at:asc');
    await table
      .getByRole('button', { name: /Requested/ })
      .first()
      .click();
    await expect(page).toHaveURL(/sort=requested_at%3Adesc|sort=requested_at:desc/);
    await expect(table.locator('caption')).toHaveText('Approval requests, newest first');
  });

  test('requester, what it changes and the day it was requested are sent and kept in the URL', async ({
    page,
  }) => {
    const console = await open(page, '/access/approvals?tab=all');
    await page.getByTestId('approvals.requester').selectOption({ label: 'Bola Admin' });
    await expect(page).toHaveURL(new RegExp(`requester_id=${OTHER_ADMIN_ID}`));
    await expect.poll(() => last(console).get('requester_id')).toBe(OTHER_ADMIN_ID);

    await page.getByTestId('approvals.target').selectOption({ label: 'Role grant' });
    await expect.poll(() => last(console).get('target_type')).toBe('admin_user_role');
    expect(last(console).get('requester_id')).toBe(OTHER_ADMIN_ID);

    const range = page.getByRole('combobox', { name: 'Requested on' });
    await expect(range).toHaveValue('any');
    expect(last(console).has('from')).toBe(false);
    await range.selectOption('7d');
    await expect(page).toHaveURL(/range=7d/);
    await expect.poll(() => last(console).has('from')).toBe(true);
    const sent = last(console);
    expect(Date.parse(sent.get('to')!) - Date.parse(sent.get('from')!)).toBeGreaterThan(
      6 * 86_400_000,
    );

    await range.selectOption('custom');
    await page.getByLabel('From', { exact: true }).fill('2026-12-08');
    await page.getByLabel('To', { exact: true }).fill('2026-12-09');
    await expect(page).toHaveURL(/range=custom&from=2026-12-08&to=2026-12-09|from=2026-12-08/);
    await expect
      .poll(
        () =>
          new Date(last(console).get('to')!).getTime() -
          new Date(last(console).get('from')!).getTime(),
      )
      .toBe(2 * 86_400_000);

    // The tab keeps the filters; the reload reads them from the URL.
    await page.reload();
    await expect(page.getByTestId('approvals.requester')).toHaveValue(OTHER_ADMIN_ID);
    await expect(page.getByTestId('approvals.target')).toHaveValue('admin_user_role');
    await expect(page.getByRole('combobox', { name: 'Requested on' })).toHaveValue('custom');
    expect(await violations(page)).toEqual([]);
  });

  test('a filter that matches nothing says so; "Anyone" clears it', async ({ page }) => {
    await open(page, '/access/approvals?tab=all&target_type=admin_user');
    await expect(page.getByTestId('approvals.empty')).toContainText(
      'No requests match these filters.',
    );
    await page.getByTestId('approvals.target').selectOption({ label: 'Anything' });
    await expect(page.getByTestId('approvals.table')).toBeVisible();
    await expect(page).not.toHaveURL(/target_type/);
  });

  test('the requester filter is offered only to admins who may list admins', async ({ page }) => {
    await open(page, '/access/approvals?tab=all', {
      permissions: ['roles.read', 'approvals.read'],
    });
    await expect(page.getByTestId('approvals.target')).toBeVisible();
    await expect(page.getByTestId('approvals.requester')).toHaveCount(0);
  });
});

test.describe('approvals list', () => {
  test('opens on the requests waiting for me, with what, who, why and the time left', async ({
    page,
  }) => {
    const console = await open(page, '/access/approvals');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Approvals');
    await expect(
      page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Approvals' }),
    ).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('button', { name: 'Waiting for me', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.getByRole('button', { name: 'All', exact: true })).toBeVisible();

    const table = page.getByTestId('approvals.table');
    await expect(table.getByRole('row')).toHaveCount(3);
    const created = table.getByRole('row', { name: /Create a role/ });
    await expect(created).toContainText('Bola Admin');
    await expect(created).toContainText('Waiting for a decision');
    await expect(created).toContainText('Expires in 67 h');
    await expect(created).toContainText('roles.manage');
    await expect(created).toContainText('…a601');
    // The reason is cut to 80 characters.
    await expect(created).toContainText(
      'Weekend badge queues grow past the two-hour target every Saturday, so a separat…',
    );
    const renamed = table.getByRole('row', { name: /Edit a role/ });
    await expect(renamed).toContainText('Tobi Admin');
    await expect(renamed).toContainText('Approver: Kemi Admin');
    await expect(renamed).toContainText(`Role …${ROLE.ghana.slice(-4)}`);
    expect(listQueries(console).at(-1)?.get('tab')).toBe('waiting');
  });

  test('my requests and all requests are their own tabs, kept in the address', async ({ page }) => {
    const console = await open(page, '/access/approvals');
    await page.getByRole('button', { name: 'My requests', exact: true }).click();
    await expect(page).toHaveURL(/\?tab=mine$/);
    const table = page.getByTestId('approvals.table');
    await expect(table.getByRole('row')).toHaveCount(3);
    await expect(table.getByRole('row', { name: /Grant a role/ })).toContainText(
      'Approver: Bola Admin',
    );
    await expect(table.getByRole('row', { name: /Retire a role/ })).toContainText(
      'Approved and done',
    );
    expect(listQueries(console).at(-1)?.get('tab')).toBe('mine');

    await page.getByRole('button', { name: 'All', exact: true }).click();
    await expect(table.getByRole('row')).toHaveCount(7);
    // An action with no label yet shows its own name.
    await expect(table.getByRole('row', { name: /report_reason\.update/ })).toContainText(
      'Expired',
    );
    await expect(table.getByRole('row', { name: /Rotate a vendor secret/ })).toContainText(
      'Approved · not finished',
    );
    expect(listQueries(console).at(-1)?.get('tab')).toBe('all');
  });

  test('without approvals.read there is no "All", even from the address', async ({ page }) => {
    const console = await open(page, '/access/approvals?tab=all', { permissions: [] });
    await expect(page.getByRole('button', { name: 'All', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Waiting for me', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    // The page is in the navigation for every admin.
    await expect(
      page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Approvals' }),
    ).toBeVisible();
    // No permission filter without the catalogue (`roles.read`).
    await expect(page.getByTestId('approvals.permission')).toHaveCount(0);
    expect(listQueries(console).every((query) => query.get('tab') !== 'all')).toBe(true);
  });

  test('filters by status and permission, and says when nothing matches', async ({ page }) => {
    const console = await open(page, '/access/approvals?tab=all');
    await page.getByTestId('approvals.status').selectOption('failed');
    const table = page.getByTestId('approvals.table');
    await expect(table.getByRole('row')).toHaveCount(2);
    expect(listQueries(console).at(-1)?.get('status')).toBe('failed');

    await page.getByTestId('approvals.permission').selectOption('roles.manage');
    await expect(page.getByTestId('approvals.empty')).toHaveText(
      'No requests match these filters.',
    );
    expect(listQueries(console).at(-1)?.get('permission_key')).toBe('roles.manage');
  });

  test('at 320 px the filters wrap and the page does not scroll sideways (P-1080 (TRX-856))', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await open(page, '/access/approvals?tab=all');
    await expect(page.getByTestId('approvals.permission')).toBeVisible();
    await expect(page.getByTestId('approvals.requester')).toBeVisible();
    // The shell's <main> scrolls on its own, so content that is too wide never shows as page
    // scroll: both are measured, and every filter ends inside <main>.
    const measured = await page.evaluate(() => {
      const main = document.getElementById('main')!;
      const right = main.getBoundingClientRect().right;
      const ends = ['approvals.status', 'approvals.permission', 'approvals.requester'].map(
        (id) =>
          document.querySelector(`[data-testid="${id}"]`)!.parentElement!.getBoundingClientRect()
            .right,
      );
      return {
        page: document.documentElement.scrollWidth <= window.innerWidth,
        main: main.scrollWidth <= main.clientWidth,
        inside: ends.every((end) => end <= right),
      };
    });
    expect(measured).toEqual({ page: true, main: true, inside: true });
  });

  test('nothing waiting says so', async ({ page }) => {
    await mockSystem(page);
    const console = await fakeConsoleApi(page, { permissions: ALL });
    answerRbac(console);
    answerApprovals(console, { items: [] });
    await page.goto('/access/approvals');
    await expect(page.getByTestId('approvals.empty')).toContainText(
      'No approvals are waiting for you.',
    );
    await expect(page.getByTestId('approvals.empty')).toContainText(
      'New requests appear here as soon as someone sends one.',
    );
  });
});

test.describe('live updates', () => {
  test('a decision on the stream reads the list again and says so', async ({ page }) => {
    await mockSystem(page);
    const console = await fakeConsoleApi(page, { permissions: ALL });
    answerRbac(console);
    answerApprovals(console);
    const event = (type: string, data: object) =>
      `event: ${type}\ndata: ${JSON.stringify({ type, data, at: new Date().toISOString() })}\n\n`;
    // The stream answers only once the list is on screen. A read still in flight would take the
    // event's re-read in (TanStack Query joins a fetch that has no data yet), so the event waits
    // for the first answer, not for the first request.
    let listShown = () => {};
    const shown = new Promise<void>((resolve) => {
      listShown = resolve;
    });
    await page.route('**/admin/v1/stream', async (route) => {
      await shown;
      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body: `retry: 3600000\n\n${event('approval.decided', {
          approval_id: APPROVAL.myGrant,
          status: 'executed',
        })}`,
      });
    });
    await page.goto('/access/approvals?tab=mine');
    await expect(page.getByTestId('approvals.table')).toBeVisible();
    const mineReads = () =>
      listQueries(console).filter((query) => query.get('tab') === 'mine').length;
    expect(mineReads()).toBe(1);
    listShown();

    const toast = page.getByRole('region', { name: 'Notifications' });
    await expect(toast).toContainText('A request you sent or decided is now done.');
    // The list was read again when the event came.
    await expect.poll(mineReads).toBe(2);
    await toast.getByRole('link', { name: 'View' }).click();
    await expect(page).toHaveURL(new RegExp(`/access/approvals/${APPROVAL.myGrant}$`));
  });
});

test.describe('a request', () => {
  test('shows the reason, every field before and after, and the audit rows', async ({ page }) => {
    await open(page, '/access/approvals');
    await page.getByRole('link', { name: 'View request: Create a role' }).click();
    await expect(page).toHaveURL(new RegExp(`/access/approvals/${APPROVAL.newRole}$`));
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Create a role');
    await expect(page.getByText(/Requested by Bola Admin ·/)).toBeVisible();
    await expect(page.getByTestId('approval.status')).toHaveText('Waiting for a decision');
    await expect(page.getByTestId('approval.reason')).toContainText('Weekend badge queues');

    const diff = page.getByRole('table', { name: /Each field as it is now/ });
    await expect(diff.getByRole('row', { name: /^Name/ })).toContainText('Not set');
    await expect(diff.getByRole('row', { name: /^Name/ })).toContainText('Weekend reviewer');
    await expect(diff.getByRole('row', { name: /^Name/ })).toContainText('added');
    await expect(diff.getByRole('row', { name: /^Permissions/ })).toContainText(
      'badges.review, users.read',
    );
    await expect(page.getByTestId('approval.facts')).toContainText('Any admin who may decide it');
    await expect(page.getByTestId('approval.facts')).toContainText('Expires in 67 h');
    await expect(page.getByRole('list', { name: 'Related audit records' })).toContainText(
      'approval.request',
    );
    await expect(page.getByTestId('approval.note')).toHaveCount(0);
  });

  test('says when the target changed after the request was sent', async ({ page }) => {
    await open(
      page,
      `/access/approvals/${APPROVAL.rename}`,
      {},
      {
        changed: { [APPROVAL.rename]: { name: 'Ghana desk' } },
      },
    );
    await expect(page.getByTestId('approval.changed')).toContainText(
      'This changed after the request was sent.',
    );
    await expect(page.getByTestId('approval.changed')).toContainText('Changed: Name.');
    const diff = page.getByRole('table', { name: /Each field as it is now/ });
    await expect(diff.getByRole('row', { name: /^Name/ })).toContainText('Ghana reviewer');
    await expect(diff.getByRole('row', { name: /^Name/ })).toContainText('Accra reviewer');
    await expect(diff.getByRole('row', { name: /^Name/ })).toContainText('changed');
    await expect(page.getByTestId('approval.facts')).toContainText('Kemi Admin');
    await page.getByTestId('approval.target').click();
    await expect(page).toHaveURL(new RegExp(`/access/roles/${ROLE.ghana}$`));
  });

  test('my own waiting request says another admin decides it', async ({ page }) => {
    await open(page, `/access/approvals/${APPROVAL.myGrant}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Grant a role');
    await expect(page.getByTestId('approval.note')).toContainText(
      "Waiting for another admin. You sent this request, so you can't approve it.",
    );
    await expect(page.getByTestId('approval.facts')).toContainText('Bola Admin');
    await page.getByTestId('approval.target').click();
    await expect(page).toHaveURL(/\/access\/grants$/);
  });

  test('a closed request says what happened', async ({ page }) => {
    await open(page, `/access/approvals/${APPROVAL.retired}`);
    await expect(page.getByTestId('approval.status')).toHaveText('Approved and done');
    await expect(page.getByTestId('approval.note')).toContainText('Approved and done.');
    await expect(page.getByTestId('approval.facts')).toContainText('Decided by');
    await expect(page.getByTestId('approval.facts')).toContainText('Bola Admin');
    // A closed request is not checked against the target now.
    await expect(page.getByTestId('approval.changed')).toHaveCount(0);

    await page.goto(`/access/approvals/${APPROVAL.failed}`);
    await expect(page.getByTestId('approval.note')).toContainText(
      "Approved, but the change didn't finish.",
    );
    await expect(page.getByTestId('approval.note')).toContainText('The vendor did not answer.');
    await expect(page.getByTestId('approval.target')).toHaveCount(0);

    await page.goto(`/access/approvals/${APPROVAL.expired}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('report_reason.update');
    await expect(page.getByTestId('approval.note')).toContainText('This request expired.');
  });

  test('a request that is not there, or not mine to see, says so', async ({ page }) => {
    await open(page, `/access/approvals/${MISSING_APPROVAL}`);
    await expect(page.getByText("This request doesn't exist, or you can't see it.")).toBeVisible();
    await page.getByTestId('approval.back').click();
    await expect(page).toHaveURL(/\/access\/approvals$/);
  });

  test('"View request" on a role opens the request', async ({ page }) => {
    await mockSystem(page);
    const console = await fakeConsoleApi(page, { permissions: ALL });
    answerRbac(console);
    // The role pages' own requests, so the one they link to can be opened.
    answerApprovals(console, { items: requests() as ApprovalFixture[] });
    await page.goto('/access/roles');
    await page.getByTestId('rbac.view-request').first().click();
    await expect(page).toHaveURL(new RegExp(`/access/approvals/${PENDING_ID}$`));
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("Change a role's permissions");
    const diff = page.getByRole('table', { name: /Each field as it is now/ });
    await expect(diff.getByRole('row', { name: /^Permissions/ })).toContainText('cases.assign');
  });
});

test.describe('deciding', () => {
  const page$ = (id: string) => `/access/approvals/${id}`;
  const decisions = (console: Awaited<ReturnType<typeof open>>, verb: string) =>
    console.sent(`POST /admin/v1/approvals/{approval_id}/${verb}`);

  test('approves with a note after "Confirm it\'s you", once, and shows it done', async ({
    page,
  }) => {
    const console = await open(page, page$(APPROVAL.rename), {
      permissions: DECIDER,
      recentlyVerified: false,
    });
    const panel = page.getByTestId('approval.decision');
    await expect(panel).toContainText('Optional to approve, required to reject');
    await panel.getByTestId('approval.note-input').fill('Checked with the Accra team.');
    await panel.getByTestId('approval.approve').click();
    const dialog = page.getByRole('alertdialog', { name: 'Approve: Edit a role?' });
    await expect(dialog).toContainText('Requested by Tobi Admin.');
    await expect(dialog).toContainText('Your note: Checked with the Accra team.');
    await dialog.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByTestId('step-up')).toContainText('Needed to approve this request.');
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();

    await expect(page.getByRole('region', { name: 'Notifications' })).toContainText(
      'Approved and done.',
    );
    await expect(page.getByTestId('approval.status')).toHaveText('Approved and done');
    await expect(page.getByTestId('approval.decision')).toHaveCount(0);
    expect(decisions(console, 'approve')).toEqual([
      { note: 'Checked with the Accra team.' },
      { note: 'Checked with the Accra team.' },
    ]);
    // The try before "Confirm it's you" and the one after carry one key: the API runs it once.
    const keys = console.keys('POST /admin/v1/approvals/{approval_id}/approve');
    expect(keys[1]).toBe(keys[0]);
  });

  test('rejecting needs a note of at least 5 characters', async ({ page }) => {
    const console = await open(page, page$(APPROVAL.newRole), { permissions: DECIDER });
    const panel = page.getByTestId('approval.decision');
    await panel.getByTestId('approval.reject').click();
    await expect(panel).toContainText('Required to reject · the requester sees it');
    await expect(panel).toContainText('Bola Admin sees your note. Nothing changes.');
    await panel.getByTestId('approval.reject-send').click();
    await expect(panel).toContainText("Say why you're rejecting it (at least 5 characters).");
    await panel.getByTestId('approval.note-input').fill('No');
    await panel.getByTestId('approval.reject-send').click();
    await expect(panel).toContainText('Note: write at least 5 characters.');
    expect(decisions(console, 'reject')).toEqual([]);

    await panel.getByTestId('approval.note-input').fill('Use the reviewer role instead.');
    await panel.getByTestId('approval.reject-send').click();
    await expect(page.getByRole('region', { name: 'Notifications' })).toContainText(
      'Rejected. The requester sees your note.',
    );
    await expect(page.getByTestId('approval.status')).toHaveText('Rejected');
    await expect(page.getByTestId('approval.note')).toContainText('Use the reviewer role instead.');
    expect(decisions(console, 'reject')).toEqual([{ note: 'Use the reviewer role instead.' }]);
  });

  test('rejects only after "Confirm it\'s you", once', async ({ page }) => {
    const console = await open(page, page$(APPROVAL.newRole), {
      permissions: DECIDER,
      recentlyVerified: false,
    });
    const panel = page.getByTestId('approval.decision');
    await panel.getByTestId('approval.reject').click();
    await panel.getByTestId('approval.note-input').fill('Use the reviewer role instead.');
    await panel.getByTestId('approval.reject-send').click();
    await expect(page.getByTestId('step-up')).toContainText('Needed to reject this request.');
    await expect(page.getByTestId('approval.status')).toHaveText('Waiting for a decision');
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();

    await expect(page.getByTestId('approval.status')).toHaveText('Rejected');
    expect(console.sent('POST /admin/v1/auth/step-up')).toHaveLength(1);
    // The refused try and the one after "Confirm it's you" carry one key.
    const keys = console.keys('POST /admin/v1/approvals/{approval_id}/reject');
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
  });

  test('an approval note shorter than 5 characters is stopped before sending', async ({ page }) => {
    const console = await open(page, page$(APPROVAL.newRole), { permissions: DECIDER });
    await page.getByTestId('approval.note-input').fill('ok');
    await page.getByTestId('approval.approve').click();
    await expect(page.getByTestId('approval.decision')).toContainText(
      'Note: write at least 5 characters.',
    );
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    expect(decisions(console, 'approve')).toEqual([]);
  });

  test('the requester can only cancel, without "Confirm it\'s you"', async ({ page }) => {
    const console = await open(page, page$(APPROVAL.myGrant), {
      permissions: DECIDER,
      recentlyVerified: false,
    });
    const panel = page.getByTestId('approval.decision');
    await expect(panel.getByTestId('approval.approve')).toHaveCount(0);
    await panel.getByTestId('approval.cancel').click();
    const dialog = page.getByRole('alertdialog', { name: 'Cancel this request?' });
    await dialog.getByRole('button', { name: 'Cancel request' }).click();
    await expect(page.getByRole('region', { name: 'Notifications' })).toContainText(
      'Request cancelled.',
    );
    await expect(page.getByTestId('approval.status')).toHaveText('Cancelled');
    expect(decisions(console, 'cancel')).toHaveLength(1);
    expect(console.sent('POST /admin/v1/auth/step-up')).toEqual([]);
  });

  test('says why an admin cannot decide, with the buttons off', async ({ page }) => {
    await open(page, page$(APPROVAL.rename));
    const panel = page.getByTestId('approval.decision');
    await expect(page.getByTestId('approval.why')).toHaveText(
      "You can't approve this: you don't hold approvals.decide.",
    );
    await expect(panel.getByTestId('approval.approve')).toHaveAttribute('aria-disabled', 'true');
    await expect(panel.getByTestId('approval.reject')).toHaveAttribute('aria-disabled', 'true');

    const named = approvals().map((item) =>
      item.id === APPROVAL.newRole ? { ...item, approver_id: OTHER_ADMIN_ID } : item,
    );
    await open(page, page$(APPROVAL.newRole), { permissions: DECIDER }, { items: named });
    await expect(page.getByTestId('approval.why')).toHaveText('Bola Admin decides this request.');
  });

  test('the API says why an admin can’t approve: scope or the action itself (GAP-MOD01-44)', async ({
    page,
  }) => {
    await open(
      page,
      page$(APPROVAL.newRole),
      { permissions: DECIDER },
      { refusals: { [APPROVAL.newRole]: { reason: 'scope', permission: null } } },
    );
    await expect(page.getByTestId('approval.why')).toHaveText(
      'You can’t approve this: your access doesn’t cover what it changes.',
    );
    await expect(page.getByTestId('approval.approve')).toHaveAttribute('aria-disabled', 'true');

    await open(
      page,
      page$(APPROVAL.newRole),
      { permissions: DECIDER },
      { refusals: { [APPROVAL.newRole]: { reason: 'not_eligible', permission: null } } },
    );
    await expect(page.getByTestId('approval.why')).toHaveText(
      'You can’t approve this kind of request.',
    );

    // Past its expiry the API answers `not_pending` while the row still says pending: no decision.
    await open(
      page,
      page$(APPROVAL.newRole),
      { permissions: DECIDER },
      { refusals: { [APPROVAL.newRole]: { reason: 'not_pending', permission: null } } },
    );
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByTestId('approval.decision')).toHaveCount(0);
  });

  test('a refusal from the API is shown, and the request is read again', async ({ page }) => {
    const console = await open(page, page$(APPROVAL.rename), { permissions: DECIDER });
    console.answer('POST /admin/v1/approvals/{approval_id}/approve', () =>
      problem(409, 'approval_target_changed'),
    );
    await page.getByTestId('approval.approve').click();
    await page
      .getByRole('alertdialog', { name: 'Approve: Edit a role?' })
      .getByRole('button', { name: 'Approve' })
      .click();
    await expect(page.getByTestId('approval.refusal')).toContainText(
      'This has changed since the request was made. Ask for a new approval.',
    );
    const reads = console.state.calls.filter(
      (call) => call.method === 'GET' && call.path === `/admin/v1/approvals/${APPROVAL.rename}`,
    );
    expect(reads.length).toBeGreaterThan(1);
  });

  test('a failed request is retried by approving it again', async ({ page }) => {
    const items = approvals().map((item) =>
      item.id === APPROVAL.failed ? { ...item, permission_key: 'roles.manage' } : item,
    );
    const console = await open(page, page$(APPROVAL.failed), { permissions: DECIDER }, { items });
    const panel = page.getByTestId('approval.decision');
    await expect(panel).toContainText('Retrying is safe: the change is never made twice.');
    await expect(panel.getByTestId('approval.note-input')).toHaveCount(0);
    await panel.getByTestId('approval.retry').click();
    await page
      .getByRole('alertdialog', { name: 'Retry: Rotate a vendor secret?' })
      .getByRole('button', { name: 'Retry' })
      .click();
    await expect(page.getByTestId('approval.status')).toHaveText('Approved and done');
    expect(decisions(console, 'approve')).toEqual([{}]);
  });

  test('approving works on a phone', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const console = await open(page, page$(APPROVAL.newRole), { permissions: DECIDER });
    await page.getByTestId('approval.approve').click();
    await page
      .getByRole('alertdialog', { name: 'Approve: Create a role?' })
      .getByRole('button', { name: 'Approve' })
      .click();
    await expect(page.getByTestId('approval.status')).toHaveText('Approved and done');
    expect(decisions(console, 'approve')).toEqual([{}]);
  });
});

test.describe('accessibility', () => {
  const pages: [string, string[]][] = [
    ['/access/approvals', ALL],
    [`/access/approvals/${APPROVAL.rename}`, ALL],
    [`/access/approvals/${APPROVAL.newRole}`, DECIDER],
  ];
  for (const [path, permissions] of pages) {
    for (const theme of ['light', 'dark'] as const) {
      test(`${path} (${permissions.length} permissions) has no violations in the ${theme} theme`, async ({
        page,
      }) => {
        await open(page, path, { permissions }, { theme });
        expect(await violations(page)).toEqual([]);
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: 900 });
          expect(await violations(page)).toEqual([]);
        }
      });
    }
  }
});
