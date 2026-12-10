import { expect, test, type Page } from '@playwright/test';
import {
  APPROVAL,
  MISSING_APPROVAL,
  answerApprovals,
  type ApprovalFixture,
} from './support/approvals';
import { WIDTHS, violations } from './support/axe';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { PENDING_ID, ROLE, answerRbac, requests } from './support/rbac';
import { mockSystem } from './support/shell';

// Admin spec A06, the reads (MOD-01-ADM-04a): the approvals list and a request's page.
// `/admin/v1` is answered by `support/console-api.ts` with the made-up requests of
// `support/approvals.ts`.
const ALL = ['roles.read', 'admins.read', 'approvals.read'];

const open = async (
  page: Page,
  path: string,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  options: { theme?: 'light' | 'dark'; changed?: Record<string, Record<string, unknown>> } = {},
) => {
  await page.addInitScript((value) => {
    if (value) localStorage.setItem('mm-theme', value);
  }, options.theme);
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: ALL, ...initial });
  answerRbac(console);
  answerApprovals(console, options.changed ? { changed: options.changed } : {});
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};
const listQueries = (console: Awaited<ReturnType<typeof open>>) =>
  console.state.calls
    .filter((call) => call.path === '/admin/v1/approvals')
    .map((call) => new URLSearchParams(call.query));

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
    // The event comes once the list was read, so the second read is its own.
    await page.route('**/admin/v1/stream', async (route) => {
      await expect.poll(() => listQueries(console).length).toBeGreaterThan(0);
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
    const toast = page.getByRole('region', { name: 'Notifications' });
    await expect(toast).toContainText('A request you sent or decided is now done.');
    await toast.getByRole('link', { name: 'View' }).click();
    await expect(page).toHaveURL(new RegExp(`/access/approvals/${APPROVAL.myGrant}$`));
    // The list was read again when the event came.
    await expect
      .poll(() => listQueries(console).filter((query) => query.get('tab') === 'mine').length)
      .toBeGreaterThan(1);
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

test.describe('accessibility', () => {
  const pages = ['/access/approvals', `/access/approvals/${APPROVAL.rename}`];
  for (const path of pages) {
    for (const theme of ['light', 'dark'] as const) {
      test(`${path} has no violations in the ${theme} theme`, async ({ page }) => {
        await open(page, path, {}, { theme });
        expect(await violations(page)).toEqual([]);
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: 900 });
          expect(await violations(page)).toEqual([]);
        }
      });
    }
  }
});
