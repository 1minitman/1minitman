import { expect, test, type Page } from '@playwright/test';
import { DOWNLOAD_PATH, answerExports, exportItem, type ExportFixture } from './support/audit';
import { WIDTHS, violations } from './support/axe';
import {
  GOOD_CODE,
  fakeConsoleApi,
  forwardClock,
  permitted,
  problem,
  type FakeConsole,
  type FakeState,
} from './support/console-api';
import { fontsReady } from './support/fonts';
import {
  HISTORY_CURSOR,
  PENDING_ID,
  REJECTED_ID,
  ROLE,
  THIRD_ADMIN_ID,
  answerRbac,
} from './support/rbac';
import { mockSystem } from './support/shell';

// Admin spec A05, the reads (MOD-01-ADM-03a): the roles list, a role, the permission catalogue,
// the matrix and the grants. `/admin/v1` is answered by `support/console-api.ts` with the
// made-up data of `support/rbac.ts`.
const ALL = ['roles.read', 'admins.read', 'approvals.read', 'config.markets'];

const open = async (
  page: Page,
  path: string,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  theme?: 'light' | 'dark',
) => {
  await page.addInitScript((value) => {
    if (value) localStorage.setItem('mm-theme', value);
  }, theme);
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: ALL, ...initial });
  answerRbac(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};
const queries = (console: Awaited<ReturnType<typeof open>>, path: string) =>
  console.state.calls.filter((call) => call.path === path).map((call) => call.query);

test.describe('roles list', () => {
  test('lists system roles first with counts, and the request waiting on a role', async ({
    page,
  }) => {
    await open(page, '/access/roles');
    const table = page.getByTestId('roles.table');
    await expect(table.getByRole('row')).toHaveCount(5);
    await expect(table.getByTestId('roles.open')).toHaveText([
      'Badge and media reviewer',
      'Super admin',
      'Ghana reviewer',
      'Lagos night reviewer',
    ]);
    await expect(table.getByRole('row', { name: /Super admin/ })).toContainText('2 of max 2');
    await expect(table.getByRole('row', { name: /Ghana reviewer/ })).toContainText('Retired');
    await expect(page.getByText('Roles: 4 · holders count live grants')).toBeVisible();
    await expect(
      page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Roles' }),
    ).toHaveAttribute('aria-current', 'page');

    const pending = page.getByTestId('rbac.pending');
    await expect(pending).toHaveCount(1);
    await expect(pending).toContainText(
      'changes to “Lagos night reviewer” (added: 1, removed: 0) sent by Bola Admin',
    );
    await expect(pending).toContainText('Expires in 68 h');
    await expect(pending).toContainText('…c41e');
    await expect(page.getByTestId('rbac.view-request')).toHaveAttribute(
      'href',
      `/access/approvals/${PENDING_ID}`,
    );
  });

  test('searches by name or key and filters by type and status', async ({ page }) => {
    await open(page, '/access/roles');
    const names = page.getByTestId('roles.table').getByTestId('roles.open');
    await page.getByTestId('roles.search').fill('night_rev');
    await expect(names).toHaveText(['Lagos night reviewer']);
    await page.getByTestId('roles.search').fill('');
    await page.getByTestId('roles.type').getByRole('button', { name: 'Custom' }).click();
    await expect(names).toHaveText(['Ghana reviewer', 'Lagos night reviewer']);
    await page.getByTestId('roles.status').selectOption('retired');
    await expect(names).toHaveText(['Ghana reviewer']);
    await page.getByTestId('roles.type').getByRole('button', { name: 'System' }).click();
    await expect(page.getByText('No roles match these filters.')).toBeVisible();
  });

  test('says when there are no custom roles yet', async ({ page }) => {
    await mockSystem(page);
    const console = await fakeConsoleApi(page, { permissions: ALL });
    answerRbac(console);
    console.answer('GET /admin/v1/roles', () => ({
      status: 200,
      json: {
        items: [
          {
            id: ROLE.superAdmin,
            key: 'super_admin',
            name: 'Super admin',
            description: 'Everything.',
            is_system: true,
            max_holders: 2,
            permission_count: 7,
            holders: 1,
            created_by: null,
            created_at: '2026-11-02T08:00:00.000Z',
            updated_at: '2026-11-02T08:00:00.000Z',
            archived_at: null,
          },
        ],
      },
    }));
    await page.goto('/access/roles');
    await expect(
      page.getByText('No custom roles yet. Clone a system role to start a custom one.'),
    ).toBeVisible();
  });

  test('shows the error with its reference when the roles cannot be read', async ({ page }) => {
    await mockSystem(page);
    const console = await fakeConsoleApi(page, { permissions: ALL });
    answerRbac(console);
    console.answer('GET /admin/v1/roles', () => ({
      status: 403,
      json: { status: 403, reason: 'permission', request_id: 'req_roles_1' },
    }));
    await page.goto('/access/roles');
    await expect(page.getByText("We couldn't load the roles.")).toBeVisible();
    await expect(page.getByText('req_roles_1')).toBeVisible();
  });
});

test.describe('a role', () => {
  test('shows a system role: its permissions by domain with flags, then its holders', async ({
    page,
  }) => {
    await open(page, `/access/roles/${ROLE.reviewer}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Badge and media reviewer');
    await expect(page.getByText('System role', { exact: true })).toBeVisible();
    await expect(page.getByText(/· Permissions: 3 · Holders: 1/)).toBeVisible();
    await expect(
      page.getByText("System roles can't be edited here.", { exact: false }),
    ).toBeVisible();
    const crumbs = page.getByRole('navigation', { name: 'Breadcrumb' });
    await expect(crumbs).toContainText('Admin & Access');
    await expect(crumbs).toContainText('Roles');

    const groups = page.getByTestId('role.permissions').getByRole('heading', { level: 2 });
    await expect(groups).toHaveText(['Members1', 'Verification1', 'Trust & Safety1']);
    await expect(page.getByTestId('role.permissions')).toContainText(
      'Review Black Badge applications',
    );
    await expect(page.getByRole('tab')).toHaveText(['Permissions', 'Holders', 'History']);

    // Arrow keys move between the tabs (WAI-ARIA tabs).
    await page.getByRole('tab', { name: 'Permissions' }).focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('tab', { name: 'Holders' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    const live = page.getByTestId('role.holders-live');
    await expect(live).toContainText('Tobi Admin');
    await expect(live).toContainText('Kemi Admin');
    await expect(page.getByText('Admins who hold this role: 1')).toBeVisible();
    const ended = page.getByTestId('role.holders-ended');
    await expect(ended).toContainText('Bola Admin');
    await expect(ended).toContainText('Queue: Badge review');
    await expect(ended).toContainText('12 Nov 2026');
  });

  test('shows a waiting request on a custom role, and a rejection with its note', async ({
    page,
  }) => {
    await open(page, `/access/roles/${ROLE.lagos}`);
    await expect(page.getByText('Custom role')).toBeVisible();
    await expect(page.getByTestId('rbac.pending')).toContainText('Lagos night reviewer');

    await page.goto(`/access/roles/${ROLE.ghana}`);
    await expect(page.getByText('This role is retired.', { exact: false })).toBeVisible();
    await expect(
      page.getByText('Not approved: Edit a role. Keep the country in the name.'),
    ).toBeVisible();
    await expect(page.getByTestId('rbac.view-request')).toHaveAttribute(
      'href',
      `/access/approvals/${REJECTED_ID}`,
    );
  });

  test('names admins by the end of their id without `admins.read`', async ({ page }) => {
    const console = await open(page, `/access/roles/${ROLE.reviewer}`, {
      permissions: ['roles.read'],
    });
    await page.getByRole('tab', { name: 'Holders' }).click();
    await expect(page.getByTestId('role.holders-live')).toContainText('Admin …00a2');
    // Without `approvals.read`, only the admin's own requests are read.
    expect(queries(console, '/admin/v1/approvals')).toEqual([
      'tab=mine&permission_key=roles.manage&limit=100',
    ]);
  });

  test('is a read-only list on a phone (board A05g)', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await open(page, `/access/roles/${ROLE.reviewer}`);
    const phone = page.getByTestId('role.phone');
    await expect(phone.getByText('Read-only')).toBeVisible();
    await expect(
      phone.getByText('Permissions: 3 · Holders: 1. The full matrix opens on a larger screen.'),
    ).toBeVisible();
    await expect(page.getByRole('tab')).toHaveCount(0);
    await expect(page.getByTestId('role.back')).toHaveAttribute('href', '/access/roles');
  });
});

test.describe("a role's history", () => {
  const HISTORY = `/admin/v1/roles/${ROLE.lagos}/history`;

  test('lists the rows newest first: when, what and who; Show more reads the next page', async ({
    page,
  }) => {
    const console = await open(page, `/access/roles/${ROLE.lagos}`);
    await expect(page.getByRole('tab')).toHaveText(['Permissions', 'Holders', 'History']);
    // Arrow keys reach the third tab, and wrap back to the first.
    await page.getByRole('tab', { name: 'Holders' }).click();
    await page.keyboard.press('ArrowRight');
    const tab = page.getByRole('tab', { name: 'History' });
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await expect(tab).toBeFocused();
    const panel = page.getByRole('tabpanel', { name: 'History' });
    const rows = panel.getByRole('list').getByRole('listitem');
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText('21 Nov 2026');
    await expect(rows.nth(0)).toContainText("Sent for approval: Change a role's permissions");
    // Pending: the requester, with no approver yet.
    await expect(rows.nth(0)).toContainText('Bola Admin');
    await expect(rows.nth(0)).not.toContainText('approved by');
    await expect(rows.nth(0)).toContainText('Reason: Night shift cover');
    await expect(rows.nth(1)).toContainText(
      'Granted to Tobi Admin (City: Lagos, ends 31 Dec 2026)',
    );
    // The executed grant, written by its approver, reads as board A05b draws it (TRX-195).
    await expect(rows.nth(1)).toContainText('Femi Ojo · approved by Kemi Admin');
    // No approval: the actor alone.
    await expect(rows.nth(2)).toContainText('Grant to Bola Admin ended');
    await expect(rows.nth(2)).toContainText('Kemi Admin');
    await expect(rows.nth(2)).not.toContainText('approved by');
    expect(queries(console, HISTORY)).toEqual(['limit=25']);

    await panel.getByRole('button', { name: 'Show more' }).click();
    await expect(rows).toHaveCount(6);
    // A grant that reached its time limit (TRX-198, board A05b).
    await expect(rows.nth(3)).toContainText('Grant to Bola Admin ended');
    await expect(rows.nth(3)).toContainText('System · time limit reached');
    await expect(rows.nth(4)).toContainText('Role edited: Name');
    // Board A05b's "{requester} · approved by {approver}" (TRX-195, GAP-MOD01-60).
    await expect(rows.nth(4)).toContainText('Bola Admin · approved by Kemi Admin');
    await expect(rows.nth(5)).toContainText('Role created as a copy of Badge and media reviewer');
    await expect(rows.nth(5)).toContainText('Bola Admin · approved by Kemi Admin');
    await expect(rows.nth(5)).toContainText('2 Nov 2026');
    await expect(panel.getByRole('button', { name: 'Show more' })).toHaveCount(0);
    expect(queries(console, HISTORY)).toEqual(['limit=25', `limit=25&cursor=${HISTORY_CURSOR}`]);

    await tab.focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('tab', { name: 'Permissions' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  test('says when nothing has been recorded for the role', async ({ page }) => {
    await open(page, `/access/roles/${ROLE.reviewer}`);
    await page.getByRole('tab', { name: 'History' }).click();
    await expect(page.getByTestId('role.history-empty')).toContainText(
      'Nothing has been recorded for this role yet.',
    );
  });

  test('shows the error with its reference, and tries again', async ({ page }) => {
    await mockSystem(page);
    const console = await fakeConsoleApi(page, { permissions: ALL });
    answerRbac(console);
    let refuse = true;
    console.answer('GET /admin/v1/roles/{role_id}/history', () =>
      refuse
        ? { status: 503, json: { status: 503, reason: 'unavailable', request_id: 'req_hist_1' } }
        : {
            status: 200,
            json: { items: [], next_cursor: null, prev_cursor: null, has_more: false },
          },
    );
    await page.goto(`/access/roles/${ROLE.lagos}`);
    await page.getByRole('tab', { name: 'History' }).click();
    await expect(page.getByText("We couldn't load this role's history.")).toBeVisible();
    await expect(page.getByText('req_hist_1', { exact: true })).toBeVisible();
    refuse = false;
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByTestId('role.history-empty')).toBeVisible();
  });

  test('is not reachable without `roles.read`: the page itself is refused', async ({ page }) => {
    await mockSystem(page);
    const console = await fakeConsoleApi(page, { permissions: ['admins.read'] });
    answerRbac(console);
    await page.goto(`/access/roles/${ROLE.lagos}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("You can't open this page");
    await expect(page.getByRole('tab')).toHaveCount(0);
    expect(queries(console, HISTORY)).toEqual([]);
  });

  test('shows a refusal from the API with its reference', async ({ page }) => {
    const console = await open(page, `/access/roles/${ROLE.lagos}`);
    console.answer('GET /admin/v1/roles/{role_id}/history', () => ({
      status: 403,
      json: { status: 403, reason: 'permission', request_id: 'req_hist_2' },
    }));
    await page.getByRole('tab', { name: 'History' }).click();
    await expect(page.getByText("We couldn't load this role's history.")).toBeVisible();
    await expect(page.getByText('req_hist_2', { exact: true })).toBeVisible();
  });
});

test.describe('permission catalogue', () => {
  test('shows one domain at a time with flags, scopes and the live roles holding each', async ({
    page,
  }) => {
    await open(page, '/access/permissions');
    await expect(page.getByText('Read-only')).toBeVisible();
    await expect(page.getByText('Permissions in total: 7')).toBeVisible();
    await expect(page.getByText('Admin & Access · permissions: 2 · sensitive: 1')).toBeVisible();

    await page.getByTestId('permissions.area').getByRole('button', { name: 'Members' }).click();
    const ban = page.getByTestId('permissions.table').getByRole('row', { name: /Ban or unban/ });
    await expect(ban).toContainText('Country or city');
    // Live roles only: the retired Ghana reviewer is not named.
    await expect(ban.getByRole('link')).toHaveText(['Super admin', 'Lagos night reviewer']);
    const read = page.getByTestId('permissions.table').getByRole('row', { name: /View member/ });
    await expect(read.getByRole('link')).toHaveText([
      'Badge and media reviewer',
      'Super admin',
      'Lagos night reviewer',
    ]);

    await page.getByTestId('permissions.approval').selectOption('yes');
    await expect(page.getByTestId('permissions.table').getByRole('row')).toHaveCount(2);
    await page.getByTestId('permissions.approval').selectOption('any');
    await page.getByTestId('permissions.search').fill('users.read');
    await expect(page.getByTestId('permissions.table').getByRole('row')).toHaveCount(2);
    await page.getByTestId('permissions.search').fill('nothing like this');
    await expect(page.getByText('No permissions match these filters.')).toBeVisible();
  });
});

test.describe('permission matrix', () => {
  test('fills a square for each permission a live role has, dashed while one waits', async ({
    page,
  }) => {
    await open(page, '/access/matrix');
    await expect(
      page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Roles' }),
    ).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('rbac.pending')).toContainText('Lagos night reviewer');
    await page.getByTestId('matrix.area').getByRole('button', { name: 'Trust & Safety' }).click();
    const table = page.getByTestId('matrix.table');
    await expect(table.getByRole('columnheader')).toHaveText([
      'Permission',
      'Badge and media reviewer',
      'Super admin',
      'Lagos night reviewer',
    ]);
    await expect(
      table.getByRole('img', {
        name: 'Assign cases for Lagos night reviewer: not granted · waiting for approval …c41e',
      }),
    ).toHaveAttribute('data-state', 'adding');
    await expect(
      table.getByRole('img', { name: 'View cases for Super admin: granted' }),
    ).toHaveAttribute('data-state', 'granted');
    await expect(
      table.getByRole('img', { name: 'Assign cases for Badge and media reviewer: not granted' }),
    ).toHaveAttribute('data-state', 'not');
  });

  test('becomes one card per role below 1024 px', async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 900 });
    await open(page, '/access/matrix');
    await expect(page.getByTestId('matrix.table')).toHaveCount(0);
    await page.getByTestId('matrix.area').getByRole('button', { name: 'Members' }).click();
    const cards = page.getByTestId('matrix.cards').locator(':scope > li');
    await expect(cards).toHaveCount(3);
    await expect(cards.nth(0)).toContainText('View member accounts (PII masked)');
    await expect(page.getByText('The full matrix opens on a larger screen.')).toBeVisible();
  });
});

const EXPORTER = [...ALL, 'audit.export'];
const MATRIX_EXPORTS = 'POST /admin/v1/matrix/exports';
/** How often the console reads an export that is still building (`export-job.tsx`). */
const BUILDING_POLL_MS = 5_000;

/**
 * `POST /matrix/exports` (needs `audit.export` and a recent check) adds a queued A05 export to
 * `items`; `answerExports` lists them and makes the download link. `refuse` answers a problem.
 */
const answerMatrixExport = (
  console: FakeConsole,
  { items = [], refuse }: { items?: ExportFixture[]; refuse?: number } = {},
) => {
  answerExports(console, { items });
  console.answer(MATRIX_EXPORTS, (_body, state) => {
    const refused = permitted(state, 'audit.export');
    if (refused) return refused;
    if (refuse) return problem(refuse, 'internal');
    const made = exportItem({
      id: '00000000-0000-4000-8000-0000000e7a05',
      module: 'A05',
      kind: 'role_matrix',
      status: 'queued',
      created_at: new Date().toISOString(),
      expires_at: null,
      row_count: null,
      bytes: null,
    });
    items.unshift(made);
    return { status: 202, json: made };
  });
};

test.describe('permission matrix export', () => {
  test('"Export CSV" is not offered without audit.export', async ({ page }) => {
    await open(page, '/access/matrix');
    await expect(page.getByTestId('matrix.table')).toBeVisible();
    await expect(page.getByTestId('matrix.export')).toHaveCount(0);
  });

  test('asks for a reason, sends CSV after "Confirm it\'s you" with one key, then downloads', async ({
    page,
  }) => {
    // The page's clock: the outcome is read again on the next poll, not after real seconds.
    await page.clock.install();
    const console = await open(page, '/access/matrix', {
      permissions: EXPORTER,
      recentlyVerified: false,
    });
    answerMatrixExport(console);
    await page.getByTestId('matrix.export').click();
    const dialog = page.getByRole('dialog', { name: 'Export the permission matrix' });
    await expect(dialog).toContainText('every permission against every live role');
    await dialog.getByTestId('matrix.export-start').click();
    await expect(dialog).toContainText('Say why you need the export.');
    await dialog.getByTestId('matrix.export-reason').fill('Why');
    await dialog.getByTestId('matrix.export-start').click();
    await expect(dialog).toContainText('Write at least 5 characters.');
    expect(console.sent(MATRIX_EXPORTS)).toEqual([]);

    await dialog.getByTestId('matrix.export-reason').fill('  Quarterly access review  ');
    await dialog.getByTestId('matrix.export-start').click();
    await expect(page.getByTestId('step-up')).toContainText(
      'Needed to export the permission matrix.',
    );
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();

    const outcome = page.getByTestId('matrix.export-outcome');
    await expect(outcome).toContainText('Building your file…');
    await expect(async () => {
      await forwardClock(page, BUILDING_POLL_MS);
      await expect(outcome).toContainText('Your export is ready', { timeout: 1_000 });
    }).toPass({ intervals: [0], timeout: 10_000 });
    // The try before "Confirm it's you" and the one after: the same body and one key.
    const body = { format: 'csv', reason: 'Quarterly access review' };
    expect(console.sent(MATRIX_EXPORTS)).toEqual([body, body]);
    const keys = console.keys(MATRIX_EXPORTS);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys[1]).toBe(keys[0]);
    expect(
      console.state.calls.some(
        (call) => call.path === '/admin/v1/exports' && call.query.includes('module=A05'),
      ),
    ).toBe(true);

    await page.route(`**${DOWNLOAD_PATH}`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/csv',
        headers: { 'content-disposition': 'attachment; filename="matrix.csv"' },
        body: 'permission,super_admin\n',
      }),
    );
    const download = page.waitForEvent('download');
    await outcome.getByTestId('matrix.export-download').click();
    expect((await download).suggestedFilename()).toBe('matrix.csv');
    expect(console.sent('POST /admin/v1/exports/{id}/download-link')).toHaveLength(1);
  });

  test('a refused export says so with its request id', async ({ page }) => {
    const console = await open(page, '/access/matrix', { permissions: EXPORTER });
    answerMatrixExport(console, { refuse: 500 });
    await page.getByTestId('matrix.export').click();
    const dialog = page.getByRole('dialog', { name: 'Export the permission matrix' });
    await dialog.getByTestId('matrix.export-reason').fill('Quarterly access review');
    await dialog.getByTestId('matrix.export-start').click();
    await expect(dialog.getByTestId('matrix.export-refusal')).toContainText('req_test_0001');
    await expect(page.getByTestId('step-up')).toHaveCount(0);
    expect(console.sent(MATRIX_EXPORTS)).toHaveLength(1);
  });

  for (const theme of ['light', 'dark'] as const) {
    test(`the export dialog has no violations in the ${theme} theme at every width`, async ({
      page,
    }) => {
      const console = await open(page, '/access/matrix', { permissions: EXPORTER }, theme);
      answerMatrixExport(console);
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 900 });
        await page.getByTestId('matrix.export').click();
        const dialog = page.getByRole('dialog', { name: 'Export the permission matrix' });
        await dialog.getByTestId('matrix.export-start').click();
        await expect(dialog).toContainText('Say why you need the export.');
        expect(await violations(page)).toEqual([]);
        await dialog.getByRole('button', { name: 'Cancel' }).click();
        await expect(dialog).toHaveCount(0);
      }
    });
  }
});

test.describe('grants', () => {
  test('lists grants with names, scopes and status; own grants say so', async ({ page }) => {
    const console = await open(page, '/access/grants');
    const table = page.getByTestId('grants.table');
    await expect(table.getByRole('row')).toHaveCount(6);
    const lagos = table
      .getByRole('row')
      .filter({ hasText: 'Tobi Admin' })
      .filter({ hasText: 'Lagos night reviewer' });
    await expect(lagos).toContainText('City: Lagos');
    await expect(lagos).toContainText('31 Dec 2026');
    // Only the signed-in admin's own grant, which the seed made ("System").
    const own = table.getByRole('row').filter({ hasText: 'Your own access' });
    await expect(own).toHaveCount(1);
    await expect(own).toContainText('Kemi Admin');
    await expect(own).toContainText('Super admin');
    await expect(own).toContainText('System');
    await expect(table.getByRole('row').filter({ hasText: 'Queue: Badge review' })).toContainText(
      'Ended',
    );

    await page.getByTestId('grants.status').selectOption('expired');
    await expect(table.getByRole('row')).toHaveCount(2);
    await page.getByTestId('grants.status').selectOption('any');
    await page.getByTestId('grants.admin').selectOption({ label: 'Tobi Admin' });
    await expect(table.getByRole('row')).toHaveCount(3);
    expect(queries(console, '/admin/v1/grants')).toContain(`limit=50&status=expired`);
    expect(queries(console, '/admin/v1/grants')).toContain(`limit=50&admin_id=${THIRD_ADMIN_ID}`);
  });

  test('offers no admin filter and no city names without the permissions for them', async ({
    page,
  }) => {
    const console = await open(page, '/access/grants', { permissions: ['roles.read'] });
    await expect(page.getByTestId('grants.admin')).toHaveCount(0);
    await expect(page.getByTestId('grants.table')).toContainText('City: 17');
    expect(queries(console, '/admin/v1/admins')).toEqual([]);
    expect(queries(console, '/admin/v1/config/markets/cities')).toEqual([]);
  });
});

test.describe('accessibility', () => {
  for (const path of [
    '/access/roles',
    `/access/roles/${ROLE.reviewer}`,
    '/access/permissions',
    '/access/matrix',
    '/access/grants',
  ]) {
    for (const theme of ['light', 'dark'] as const) {
      test(`${path} has no violations in the ${theme} theme at every width`, async ({ page }) => {
        await open(page, path, {}, theme);
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: 900 });
          await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
          expect(await violations(page)).toEqual([]);
        }
      });
    }
  }
  for (const theme of ['light', 'dark'] as const) {
    test(`a role's History tab has no violations in the ${theme} theme at every width`, async ({
      page,
    }) => {
      await open(page, `/access/roles/${ROLE.lagos}`, {}, theme);
      await page.getByRole('tab', { name: 'History' }).click();
      await page.getByRole('button', { name: 'Show more' }).click();
      // Six rows, the system's time-limit row (TRX-198) among them.
      await expect(page.getByTestId('role.history-list').getByRole('listitem')).toHaveCount(6);
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 900 });
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
        expect(await violations(page)).toEqual([]);
      }
    });
  }
});
