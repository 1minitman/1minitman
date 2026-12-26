import { expect, test, type Page } from '@playwright/test';
import { WIDTHS, violations } from './support/axe';
import {
  ADMIN_ID,
  GOOD_CODE,
  OTHER_ADMIN_ID,
  fakeConsoleApi,
  problem,
  type FakeState,
} from './support/console-api';
import { fontsReady } from './support/fonts';
import { ROLE, THIRD_ADMIN_ID, answerRbac, answerRbacWrites, requestId } from './support/rbac';
import { mockSystem } from './support/shell';

// Admin spec A05, the writes (MOD-01-ADM-03b): the role builder (new, clone, edit), retire and
// restore, grants (the drawer, revoke, extend) and editing the matrix. Every write becomes a
// request for a second admin; the fake answers 202 as the API does (`support/rbac.ts`).
const READS = ['roles.read', 'admins.read', 'approvals.read', 'config.markets'];
const MANAGE = [...READS, 'roles.manage'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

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
  const console = await fakeConsoleApi(page, { permissions: MANAGE, ...initial });
  answerRbac(console);
  answerRbacWrites(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};
const reason = (page: Page) => page.getByTestId('rbac.reason');
const dialog = (page: Page) => page.getByRole('alertdialog');
const confirmInDialog = async (page: Page, text = 'Night shift cover') => {
  await dialog(page).getByLabel('Reason').fill(text);
  await dialog(page).getByRole('button', { name: 'Send for approval' }).click();
};
const sentId = (n: number) => `…${requestId(n).slice(-4)}`;

test.describe('role builder', () => {
  test('clones a role as it is: the key comes from the name, and the request is a clone', async ({
    page,
  }) => {
    const console = await open(page, `/access/roles/new?from=${ROLE.reviewer}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('New role');
    await expect(
      page.getByText('Cloned from Badge and media reviewer. Name it, choose its permissions'),
    ).toBeVisible();
    await expect(page.getByTestId('builder.diff')).toHaveText(
      'Same permissions as Badge and media reviewer so far.',
    );
    await page.getByTestId('builder.name').fill('Abuja night reviewer');
    await expect(page.getByTestId('builder.key')).toHaveValue('abuja_night_reviewer');
    await page.getByTestId('builder.description').fill('Badge reviewers on the Abuja night shift.');
    await reason(page).fill('Night shift cover');
    await page.getByTestId('builder.send').click();
    await expect(page.getByTestId('rbac.sent')).toContainText(
      'Sent for approval. Anyone who can approve it will see it.',
    );
    await expect(page.getByTestId('rbac.sent')).toContainText(sentId(1));
    await expect(page.getByTestId('rbac.view-request')).toHaveAttribute(
      'href',
      `/access/approvals/${requestId(1)}`,
    );
    expect(console.sent('POST /admin/v1/roles/{role_id}/clone')).toEqual([
      {
        key: 'abuja_night_reviewer',
        name: 'Abuja night reviewer',
        description: 'Badge reviewers on the Abuja night shift.',
        reason: 'Night shift cover',
      },
    ]);
    expect(console.keys('POST /admin/v1/roles/{role_id}/clone')[0]).toMatch(UUID);
    // Sent once: the button is off and says why.
    await expect(page.getByTestId('builder.send')).toHaveAttribute('aria-disabled', 'true');
    await expect(page.getByText('Already sent. It waits for a second admin.')).toBeVisible();
  });

  test('a clone with changed permissions is a new role with the full set and its dependencies', async ({
    page,
  }) => {
    const console = await open(page, `/access/roles/new?from=${ROLE.reviewer}`);
    await page.getByTestId('builder.permission.users.ban').check();
    await expect(page.getByTestId('builder.diff')).toContainText('Adds Ban or unban');
    await expect(page.getByTestId('builder.permission.users.read')).toBeDisabled();
    await expect(page.getByTestId('builder.permissions')).toContainText(
      'Needed by “Ban or unban”, so it stays ticked',
    );
    await page.getByTestId('builder.name').fill('Abuja night reviewer');
    await page.getByTestId('builder.description').fill('Reviewers who can also ban at night.');
    await reason(page).fill('Night shift cover');
    await page.getByTestId('builder.send').click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    expect(console.sent('POST /admin/v1/roles/{role_id}/clone')).toEqual([]);
    expect(console.sent('POST /admin/v1/roles')).toEqual([
      {
        key: 'abuja_night_reviewer',
        name: 'Abuja night reviewer',
        description: 'Reviewers who can also ban at night.',
        permissions: ['badges.review', 'cases.read', 'users.ban', 'users.read'],
        reason: 'Night shift cover',
      },
    ]);
  });

  test('lists what to fix before sending, and words a key that is taken', async ({ page }) => {
    const console = await open(page, '/access/roles/new');
    await page.getByTestId('builder.send').click();
    const summary = page.getByTestId('rbac.error-summary');
    await expect(summary).toContainText('Fields that need fixing: 5');
    // P-1080 (TRX-856): focused and not also an alert, so it is announced once.
    await expect(summary).toBeFocused();
    await expect(summary).not.toHaveAttribute('role', 'alert');
    await expect(summary.getByRole('link')).toHaveText([
      'Name: write 2 to 60 characters.',
      'Key: 3 to 40 lower-case letters or underscores.',
      'Description: write 10 to 500 characters.',
      'Permissions: choose at least one.',
      'Reason: write 5 to 2,000 characters.',
    ]);
    await expect(
      page.getByText('Fields that need fixing: 5. Fix them, then send again.'),
    ).toBeVisible();
    expect(console.sent('POST /admin/v1/roles')).toEqual([]);

    console.answer('POST /admin/v1/roles', () =>
      problem(409, 'duplicate', { detail: 'a role with this key exists' }),
    );
    await page.getByTestId('builder.name').fill('Reviewer');
    await page.getByTestId('builder.key').fill('reviewer');
    await page.getByTestId('builder.description').fill('A second reviewer role for tests.');
    await page.getByTestId('builder.permission.cases.assign').check();
    await expect(page.getByTestId('builder.permission.cases.read')).toBeChecked();
    await reason(page).fill('Night shift cover');
    await page.getByTestId('builder.send').click();
    await expect(
      page.getByText('Key is already used by another role. Choose another key.'),
    ).toBeVisible();
    await expect(page.getByTestId('rbac.sent')).toHaveCount(0);
  });

  test('an edit sends only what changed: two requests behind one "Confirm it\'s you"', async ({
    page,
  }) => {
    const console = await open(page, `/access/roles/${ROLE.lagos}/edit`, {
      recentlyVerified: false,
    });
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Edit “Lagos night reviewer”');
    await expect(page.getByTestId('builder.key')).toHaveAttribute('readonly', '');
    await reason(page).fill('Night shift cover');
    await page.getByTestId('builder.send').click();
    // P-1080 (TRX-856): shown by Send, so it is announced as a status.
    await expect(
      page
        .getByRole('status')
        .filter({ hasText: 'Nothing has changed yet. Change something before sending.' }),
    ).toBeVisible();

    await page.getByTestId('builder.name').fill('Lagos nights');
    await page.getByTestId('builder.permission.cases.assign').check();
    await expect(page.getByTestId('builder.permissions')).toContainText(
      'Also needs “View cases”, already included',
    );
    await expect(page.getByTestId('builder.affects')).toHaveText(
      'Affects: Tobi Admin, who hold it now.',
    );
    await reason(page).fill('Night shift cover');
    await page.getByTestId('builder.send').click();
    await expect(page.getByTestId('step-up')).toContainText('Needed to change a role.');
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();
    await expect(page.getByTestId('rbac.sent').getByRole('status')).toHaveCount(2);
    expect(console.sent('POST /admin/v1/auth/step-up')).toHaveLength(1);
    expect(console.sent('PATCH /admin/v1/roles/{role_id}')).toEqual([
      { name: 'Lagos nights', reason: 'Night shift cover' },
      { name: 'Lagos nights', reason: 'Night shift cover' },
    ]);
    // The retry after "Confirm it's you" carries the same key, so the API runs it once.
    const keys = console.keys('PATCH /admin/v1/roles/{role_id}');
    expect(keys[0]).toMatch(UUID);
    expect(keys[1]).toBe(keys[0]);
    expect(console.sent('PUT /admin/v1/roles/{role_id}/permissions')).toEqual([
      {
        permissions: ['badges.review', 'cases.assign', 'cases.read', 'users.ban', 'users.read'],
        reason: 'Night shift cover',
      },
    ]);
  });

  test('after a partial send, sending again sends only the refused request', async ({ page }) => {
    const console = await open(page, `/access/roles/${ROLE.lagos}/edit`);
    let tries = 0;
    console.answer('PUT /admin/v1/roles/{role_id}/permissions', () => {
      tries += 1;
      return tries === 1
        ? problem(409, 'illegal_state')
        : {
            status: 202,
            json: {
              approval_id: requestId(9),
              status: 'pending',
              expires_at: new Date(Date.now() + 72 * 3_600_000).toISOString(),
            },
          };
    });
    await page.getByTestId('builder.name').fill('Lagos nights');
    await page.getByTestId('builder.permission.cases.assign').check();
    await reason(page).fill('Night shift cover');
    await page.getByTestId('builder.send').click();
    await expect(page.getByTestId('rbac.sent').getByRole('status')).toHaveCount(1);
    await expect(page.getByTestId('builder.send')).not.toHaveAttribute('aria-disabled', 'true');

    await page.getByTestId('builder.send').click();
    await expect(page.getByTestId('rbac.sent').getByRole('status')).toHaveCount(2);
    await expect(page.getByTestId('builder.send')).toHaveAttribute('aria-disabled', 'true');
    // The accepted change went once; only the refused one went again.
    expect(console.sent('PATCH /admin/v1/roles/{role_id}')).toEqual([
      { name: 'Lagos nights', reason: 'Night shift cover' },
    ]);
    expect(console.sent('PUT /admin/v1/roles/{role_id}/permissions')).toHaveLength(2);
  });

  test('system roles are not edited, and phones get no builder', async ({ page }) => {
    await open(page, `/access/roles/${ROLE.reviewer}/edit`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Edit');
    await expect(
      page.getByText("System roles can't be edited here.", { exact: false }),
    ).toBeVisible();
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/access/roles/new');
    await expect(page.getByText('Open on a larger screen to do this.')).toBeVisible();
  });
});

test.describe('retire and restore', () => {
  test('a custom role is retired from the list with a reason; a retired one offers restore', async ({
    page,
  }) => {
    const console = await open(page, '/access/roles');
    const table = page.getByTestId('roles.table');
    const lagos = table.getByRole('row').filter({ hasText: 'Lagos night reviewer' });
    const system = table.getByRole('row').filter({ hasText: 'Super admin' });
    await expect(system.getByTestId('roles.copy')).toBeVisible();
    await expect(system.getByTestId('roles.edit')).toHaveCount(0);
    await expect(system.getByTestId('roles.retire')).toHaveCount(0);
    await expect(
      table.getByRole('row').filter({ hasText: 'Ghana reviewer' }).getByTestId('roles.restore'),
    ).toBeVisible();

    await lagos.getByTestId('roles.retire').click();
    await expect(dialog(page)).toContainText('Retire “Lagos night reviewer”?');
    await confirmInDialog(page);
    await expect(dialog(page)).toHaveCount(0);
    await expect(page.getByTestId('rbac.sent')).toContainText(sentId(1));
    expect(console.sent('POST /admin/v1/roles/{role_id}/retire')).toEqual([
      { reason: 'Night shift cover' },
    ]);
  });

  test('a role page offers its actions and "Grant to an admin"', async ({ page }) => {
    await open(page, `/access/roles/${ROLE.lagos}`);
    await expect(page.getByTestId('role.edit')).toHaveAttribute(
      'href',
      `/access/roles/${ROLE.lagos}/edit`,
    );
    await expect(page.getByTestId('role.copy')).toHaveAttribute(
      'href',
      `/access/roles/new?from=${ROLE.lagos}`,
    );
    await page.getByRole('tab', { name: 'Holders' }).click();
    await page.getByTestId('role.grant').click();
    await expect(page).toHaveURL(new RegExp(`/access/grants\\?grant=${ROLE.lagos}$`));
    await expect(page.getByTestId('grant.role')).toHaveValue(ROLE.lagos);
  });

  test('without roles.manage nothing can be changed', async ({ page }) => {
    await open(page, '/access/roles', { permissions: READS });
    await expect(page.getByTestId('roles.new')).toHaveCount(0);
    await expect(page.getByTestId('roles.copy')).toHaveCount(0);
    await page.goto('/access/grants');
    await expect(page.getByTestId('grants.new')).toHaveCount(0);
    await expect(page.getByTestId('grants.revoke')).toHaveCount(0);
    await page.goto('/access/matrix');
    await expect(page.getByTestId('matrix.table')).toBeVisible();
    await expect(page.getByTestId('matrix.edit')).toHaveCount(0);
  });
});

test.describe('grants', () => {
  test('grants a role in a city, with an end date and a reason', async ({ page }) => {
    const console = await open(page, '/access/grants');
    await page.getByTestId('grants.new').click();
    const form = page.getByTestId('grant.form');
    await form.getByTestId('grant.admin').selectOption({ label: 'Bola Admin' });
    await form.getByTestId('grant.role').selectOption({ label: 'Lagos night reviewer' });
    await form.getByLabel('City').check();
    await form.getByTestId('grant.value').selectOption({ label: 'Lagos, NG' });
    await form.getByTestId('grant.ends').fill('2027-06-30');
    await reason(page).fill('Cover the night queue');
    await form.getByTestId('grant.send').click();
    await expect(form.getByTestId('rbac.sent')).toContainText(sentId(1));
    await expect(form).toContainText("The grant starts once it's approved.");
    expect(console.sent('POST /admin/v1/grants')).toEqual([
      {
        admin_id: OTHER_ADMIN_ID,
        role_id: ROLE.lagos,
        scope_kind: 'city',
        scope_value: '17',
        expires_at: '2027-06-30T23:59:59.000Z',
        reason: 'Cover the night queue',
      },
    ]);
  });

  test('refuses before asking: your own access, and a role at its holder limit', async ({
    page,
  }) => {
    const console = await open(page, '/access/grants');
    await page.getByTestId('grants.new').click();
    const form = page.getByTestId('grant.form');
    await form.getByTestId('grant.admin').selectOption(ADMIN_ID);
    await form.getByTestId('grant.role').selectOption({ label: 'Badge and media reviewer' });
    await expect(form.getByText("You can't change your own access.")).toBeVisible();
    await expect(form.getByTestId('grant.send')).toHaveAttribute('aria-disabled', 'true');

    await form.getByTestId('grant.admin').selectOption(THIRD_ADMIN_ID);
    await form.getByTestId('grant.role').selectOption({ label: 'Super admin' });
    await expect(form.getByText('“Super admin” is at its holder limit (2).')).toBeVisible();
    await expect(form.getByTestId('grant.block')).toHaveText(
      'Held now by: Kemi Admin and Bola Admin. End one of their grants first.',
    );
    await expect(form.getByTestId('grant.send')).toHaveAttribute('aria-disabled', 'true');
    expect(console.sent('POST /admin/v1/grants')).toEqual([]);
  });

  test('extends a grant to a later date, and revokes one with a reason', async ({ page }) => {
    const console = await open(page, '/access/grants');
    const table = page.getByTestId('grants.table');
    const lagos = table.getByRole('row').filter({ hasText: 'City: Lagos' });
    await lagos.getByTestId('grants.extend').click();
    await expect(dialog(page)).toContainText('Extend “Lagos night reviewer” for Tobi Admin?');
    await dialog(page).getByTestId('grant.extend-date').fill('2026-12-30');
    await confirmInDialog(page);
    await expect(dialog(page)).toContainText('New end date: choose a date after the current one.');
    await dialog(page).getByTestId('grant.extend-date').fill('2027-01-31');
    await dialog(page).getByRole('button', { name: 'Send for approval' }).click();
    await expect(dialog(page)).toHaveCount(0);
    expect(console.sent('POST /admin/v1/grants/{grant_id}/extend')).toEqual([
      { expires_at: '2027-01-31T23:59:59.000Z', reason: 'Night shift cover' },
    ]);

    // An ended grant can still be revoked (it frees the scope for a new grant).
    const ended = table.getByRole('row').filter({ hasText: 'Queue: Badge review' });
    await expect(ended.getByTestId('grants.extend')).toHaveCount(0);
    await ended.getByTestId('grants.revoke').click();
    await expect(dialog(page)).toContainText('Remove “Badge and media reviewer” from Bola Admin?');
    await confirmInDialog(page, 'Queue backlog cleared');
    await expect(page.getByTestId('rbac.sent').getByRole('status')).toHaveCount(2);
    expect(console.sent('POST /admin/v1/grants/{grant_id}/revoke')).toEqual([
      { reason: 'Queue backlog cleared' },
    ]);
  });

  test('a refusal at its holder limit names the limit the API gives', async ({ page }) => {
    const console = await open(page, '/access/grants');
    console.answer('POST /admin/v1/grants', () =>
      problem(409, 'illegal_state', { limit: 5, used: 5 }),
    );
    await page.getByTestId('grants.new').click();
    const form = page.getByTestId('grant.form');
    await form.getByTestId('grant.admin').selectOption({ label: 'Bola Admin' });
    await form.getByTestId('grant.role').selectOption({ label: 'Lagos night reviewer' });
    await reason(page).fill('Cover the night queue');
    await form.getByTestId('grant.send').click();
    await expect(
      form.getByText(
        'This role has as many holders as it allows (5 of 5). End one of their grants first.',
      ),
    ).toBeVisible();
  });
});

test.describe('matrix editing', () => {
  test('ticks squares in a custom role, keeps dependencies, and sends one request per role', async ({
    page,
  }) => {
    const console = await open(page, '/access/matrix');
    await page.getByTestId('matrix.edit').click();
    await expect(page.getByTestId('matrix.editing')).toHaveText(
      "Select a square in a custom role's column to change it.",
    );
    await page.getByTestId('matrix.area').getByRole('button', { name: 'Trust & Safety' }).click();
    const table = page.getByTestId('matrix.table');
    // System roles stay read-only squares.
    await expect(
      table.getByRole('img', { name: 'Assign cases for Super admin: granted' }),
    ).toBeVisible();
    const assign = table.getByRole('button', {
      name: 'Assign cases for Lagos night reviewer: not granted',
    });
    await assign.click();
    await expect(
      table.getByRole('button', {
        name: 'Assign cases for Lagos night reviewer: granted (changed)',
      }),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(
      table.getByRole('button', { name: 'View cases for Lagos night reviewer: granted' }),
    ).toHaveAttribute('aria-disabled', 'true');
    await expect(page.getByTestId('matrix.editing')).toHaveText(
      'Changes marked with a dashed outline: 1.',
    );
    await page.getByTestId('matrix.send').click();
    await expect(dialog(page)).toContainText(
      'One request for each role changed: Lagos night reviewer.',
    );
    await confirmInDialog(page);
    await expect(page.getByTestId('rbac.sent')).toContainText(sentId(1));
    await expect(page.getByTestId('matrix.edit')).toBeVisible();
    expect(console.sent('PUT /admin/v1/roles/{role_id}/permissions')).toEqual([
      {
        permissions: ['badges.review', 'cases.assign', 'cases.read', 'users.ban', 'users.read'],
        reason: 'Night shift cover',
      },
    ]);
  });
});

test.describe('accessibility', () => {
  const pages: [string, (page: Page) => Promise<void>][] = [
    [`/access/roles/new?from=${ROLE.reviewer}`, async () => undefined],
    [
      '/access/grants',
      async (page) => {
        await page.getByTestId('grants.new').click();
        await expect(page.getByTestId('grant.form')).toBeVisible();
      },
    ],
    [
      '/access/matrix',
      async (page) => {
        await page.getByTestId('matrix.edit').click();
      },
    ],
  ];
  for (const [path, prepare] of pages) {
    for (const theme of ['light', 'dark'] as const) {
      test(`${path} (writing) has no violations in the ${theme} theme`, async ({ page }) => {
        await open(page, path, {}, theme);
        await prepare(page);
        expect(await violations(page)).toEqual([]);
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: 900 });
          expect(await violations(page)).toEqual([]);
        }
      });
    }
  }
});
