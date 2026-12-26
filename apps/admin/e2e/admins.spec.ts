import { expect, test, type Page } from '@playwright/test';
import { EXPIRED_ID, MISSING_ID, adminQueries, adminRows, answerAdmins } from './support/admins';
import { answerApprovals } from './support/approvals';
import { answerAudit, auditQueries } from './support/audit';
import { WIDTHS, violations } from './support/axe';
import {
  EDGE_WINDOWS,
  OTHER_ADMIN_ID,
  fakeConsoleApi,
  fakeSession,
  type FakeAdminSession,
  type FakeState,
} from './support/console-api';
import { fontsReady } from './support/fonts';
import { THIRD_ADMIN_ID, answerRbac } from './support/rbac';
import { mockSystem } from './support/shell';

// Admin spec A08, the reads (MOD-01-ADM-06a): the admins list and one admin's five tabs.
// `/admin/v1` is answered by `support/console-api.ts` with the made-up admins of
// `support/admins.ts`. Nothing on these pages changes an admin.
test.use({ timezoneId: 'Africa/Lagos' });

const READER = ['admins.read', 'roles.read', 'audit.read'];
const MANAGER = [...READER, 'admins.manage'];

const bolaSession: FakeAdminSession = {
  ...fakeSession({
    id: '00000000-0000-4000-8000-0000000005e5',
    user_agent: EDGE_WINDOWS,
  }),
  admin_id: OTHER_ADMIN_ID,
  admin_display_name: 'Bola Admin',
  admin_email_masked: 'b***@console.test',
};

const open = async (
  page: Page,
  path: string,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  options: { theme?: 'light' | 'dark'; rows?: ReturnType<typeof adminRows> } = {},
) => {
  const { theme, rows } = options;
  await page.addInitScript((value) => {
    if (value) localStorage.setItem('mm-theme', value);
  }, theme);
  await mockSystem(page);
  const console = await fakeConsoleApi(page, {
    permissions: READER,
    adminSessions: [bolaSession],
    ...initial,
  });
  answerRbac(console);
  answerApprovals(console);
  answerAudit(console);
  answerAdmins(console, rows ? { rows } : {});
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};

test.describe('admins list', () => {
  test('lists every admin with roles, status, second factor and invites', async ({ page }) => {
    const console = await open(page, '/access/admins');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Admins');
    await expect(
      page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Admins' }),
    ).toHaveAttribute('aria-current', 'page');

    const table = page.getByTestId('admins.table');
    await expect(table.getByRole('row')).toHaveCount(6);
    const bola = table.getByRole('row', { name: /Bola Admin/ });
    await expect(bola).toContainText('Badge and media reviewer');
    await expect(bola).toContainText('Super admin (break-glass)');
    await expect(bola).toContainText('Active');
    await expect(bola).toContainText('1 · Authenticator app');
    await expect(table.getByRole('row', { name: /Ada/ }).first()).toContainText('(you)');
    await expect(table.getByRole('row', { name: /Tobi Admin/ })).toContainText('No second factor');
    await expect(table.getByRole('row', { name: /Kemi Invitee/ })).toContainText(
      'Invite open until',
    );
    await expect(table.getByRole('row', { name: /Femi Invitee/ })).toContainText('Invite expired');
    await expect(page.getByTestId('admins.mfa-banner')).toContainText(
      'Some admins have no second factor',
    );

    const [query] = adminQueries(console);
    expect(query?.get('limit')).toBe('50');
    expect(query?.get('sort')).toBeNull();
  });

  test('the banner shows only admins with no second factor, kept in the address', async ({
    page,
  }) => {
    const console = await open(page, '/access/admins');
    await page.getByTestId('admins.mfa-banner-link').click();
    await expect(page).toHaveURL(/mfa_gap=/);
    await expect.poll(() => adminQueries(console).at(-1)?.get('mfa_gap')).toBe('true');
    const table = page.getByTestId('admins.table');
    await expect(table.getByRole('row')).toHaveCount(2);
    await expect(table).toContainText('Tobi Admin');
    await expect(page.getByTestId('admins.mfa-banner')).toHaveCount(0);

    await page
      .getByRole('button', { name: 'Remove filter Second factor: No second factor' })
      .click();
    await expect(page).not.toHaveURL(/mfa_gap/);
    await expect(table.getByRole('row')).toHaveCount(6);
  });

  test('Clear all takes the search and the filters off the address (P-1108)', async ({ page }) => {
    await open(page, '/access/admins?q=ada&status=active');
    await page.getByRole('button', { name: 'Clear all' }).click();
    await expect(page).not.toHaveURL(/[?&](q|status)=/);
    await expect(page.getByRole('searchbox').first()).toHaveValue('');
  });

  test('keeps filters typed plainly in the address', async ({ page }) => {
    // The router reads these as a boolean and a number; the API still gets its own text.
    const console = await open(page, '/access/admins?mfa_gap=true&inactive_days=60');
    await expect.poll(() => adminQueries(console).length).toBeGreaterThan(0);
    const [query] = adminQueries(console);
    expect(query?.get('mfa_gap')).toBe('true');
    expect(query?.get('inactive_days')).toBe('60');
  });

  test('sorts, searches and filters through the API', async ({ page }) => {
    const console = await open(page, '/access/admins');
    await page.getByTestId('admins.sort').selectOption('display_name:asc');
    await expect(page).toHaveURL(/sort=display_name/);
    await expect.poll(() => adminQueries(console).at(-1)?.get('sort')).toBe('display_name:asc');

    await page.getByRole('searchbox', { name: 'Search admins' }).fill('bo');
    await expect.poll(() => adminQueries(console).at(-1)?.get('q')).toBe('bo');
    await expect(page.getByTestId('admins.table').getByRole('row')).toHaveCount(2);
    await page.getByRole('searchbox', { name: 'Search admins' }).fill('');
    await expect(page.getByTestId('admins.table').getByRole('row')).toHaveCount(6);

    await page.getByRole('button', { name: 'More filters' }).click();
    await page.getByTestId('admins.filter.status').selectOption('suspended');
    await page.getByTestId('admins.filter.inactive').selectOption('60');
    await page.getByTestId('admins.filter.country').fill('N1');
    await page.getByTestId('admins.filters-apply').click();
    await expect(page.getByText('Enter a two-letter country code, for example NG.')).toBeVisible();
    await page.getByTestId('admins.filter.country').fill('ng');
    await page.getByTestId('admins.filters-apply').click();
    await page.getByRole('button', { name: 'Close' }).click();
    await expect.poll(() => adminQueries(console).at(-1)?.get('status')).toBe('suspended');
    const last = adminQueries(console).at(-1);
    expect(last?.get('inactive_days')).toBe('60');
    expect(last?.get('country')).toBe('NG');
    expect(last?.get('sort')).toBe('display_name:asc');
    await expect(page.getByTestId('admins.table').getByRole('row')).toHaveCount(2);
  });

  test('says when there is nobody, nobody matches, or only you', async ({ page }) => {
    await open(page, '/access/admins', {}, { rows: [] });
    await expect(page.getByTestId('admins.empty')).toContainText('No admins yet.');

    await page.goto('/access/admins?status=deactivated');
    await expect(page.getByTestId('admins.empty')).toContainText('No admins match these filters.');
  });

  test('with only you, says nobody else is here', async ({ page }) => {
    await open(page, '/access/admins', {}, { rows: adminRows().slice(0, 1) });
    await expect(page.getByTestId('admins.only-you')).toHaveText('No admins besides you.');
  });

  test('without admins.read, the shell says the page is not theirs and asks the API nothing', async ({
    page,
  }) => {
    const console = await open(page, '/access/admins', { permissions: ['roles.read'] });
    await expect(page.getByTestId('shell.access.denied')).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("You can't open this page");
    await expect(
      page.getByText("Admins needs a permission you don't have. Ask a super admin if you need it."),
    ).toBeVisible();
    expect(console.sent('GET /admin/v1/admins')).toHaveLength(0);
    // Back to the first page they may open: Roles, under "Admin & Access".
    await page.getByTestId('shell.access.home').click();
    await expect(page).toHaveURL(/\/access\/roles$/);
  });

  test('shows as cards on a phone, with no way to change anyone', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await open(page, '/access/admins');
    await expect(page.getByRole('link', { name: 'Bola Admin' })).toBeVisible();
    await expect(
      page.getByRole('button', { name: /invite|suspend|deactivate|reset|unlock|edit/i }),
    ).toHaveCount(0);
  });
});

test.describe('one admin', () => {
  test('opens from the list on the profile, with status and lock badges', async ({ page }) => {
    await open(page, '/access/admins');
    await page.getByRole('link', { name: 'Bola Admin' }).click();
    await expect(page).toHaveURL(new RegExp(`/access/admins/${OTHER_ADMIN_ID}$`));
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Bola Admin');
    await expect(page.getByTestId('admin.badges')).toContainText('Active');
    await expect(page.getByTestId('admin.badges')).toContainText('Sign-in locked');
    const profile = page.getByTestId('admin.tab.profile');
    await expect(profile).toContainText('Bola Admin Example');
    await expect(profile).toContainText('bola@console.test');
    await expect(profile.getByRole('link', { name: 'Ada' })).toBeVisible();
    await expect(profile).toContainText(OTHER_ADMIN_ID);
    await expect(
      page.getByRole('button', { name: /suspend|deactivate|reset|unlock/i }),
    ).toHaveCount(0);
  });

  test('roles: scope, end and break-glass, with the way to the grants page', async ({ page }) => {
    await open(page, `/access/admins/${OTHER_ADMIN_ID}`);
    await page.getByRole('button', { name: 'Roles' }).click();
    await expect(page).toHaveURL(/tab=roles/);
    const roles = page.getByTestId('admin.roles');
    await expect(roles.getByRole('row', { name: /Badge and media reviewer/ })).toContainText(
      'Country: NG',
    );
    const glass = roles.getByRole('row', { name: /Super admin/ });
    await expect(glass).toContainText('Break-glass');
    await expect(glass).toContainText('Everywhere');
    await page.getByTestId('admin.grants-link').click();
    await expect(page).toHaveURL(/\/access\/grants$/);
  });

  test('sessions: this admin only, with admins.manage', async ({ page }) => {
    const console = await open(page, `/access/admins/${OTHER_ADMIN_ID}?tab=sessions`, {
      permissions: MANAGER,
    });
    await expect(page.getByTestId('admin.sessions')).toContainText('Edge on Windows');
    const call = console.state.calls.find((item) => item.path === '/admin/v1/admin-sessions');
    expect(new URLSearchParams(call?.query).get('admin_id')).toBe(OTHER_ADMIN_ID);
  });

  test('sessions and activity say which permission they need', async ({ page }) => {
    const console = await open(page, `/access/admins/${OTHER_ADMIN_ID}?tab=sessions`, {
      permissions: ['admins.read'],
    });
    await expect(page.getByTestId('admin.tab-denied')).toContainText(
      'It needs the admins.manage permission.',
    );
    await page.getByRole('button', { name: 'Activity' }).click();
    await expect(page.getByTestId('admin.tab-denied')).toContainText(
      'It needs the audit.read permission.',
    );
    expect(console.state.calls.some((item) => item.path === '/admin/v1/admin-sessions')).toBe(
      false,
    );
    expect(auditQueries(console)).toEqual([]);
  });

  test('activity: 30 days of this admin in the audit log, each row opens', async ({ page }) => {
    const console = await open(page, `/access/admins/${OTHER_ADMIN_ID}?tab=activity`);
    const activity = page.getByTestId('admin.activity');
    await expect(activity.getByRole('row')).toHaveCount(3);
    const [query] = auditQueries(console);
    expect(query?.get('admin_id')).toBe(OTHER_ADMIN_ID);
    const span = Date.parse(query?.get('to') ?? '') - Date.parse(query?.get('from') ?? '');
    expect(span).toBe(30 * 86_400_000);
    await activity.getByTestId('admin.activity-view').first().click();
    await expect(page).toHaveURL(/\/access\/audit\/.+\/44820$/);
  });

  test('security: factors, the lock with its open incident, and codes as a count', async ({
    page,
  }) => {
    await open(page, `/access/admins/${OTHER_ADMIN_ID}?tab=security`);
    const factors = page.getByTestId('admin.factors');
    await expect(factors.getByRole('row', { name: /Work laptop/ })).toContainText('In use');
    await expect(factors.getByRole('row', { name: /Work laptop/ })).toContainText('Passkey');
    await expect(factors.getByRole('row', { name: /Old phone/ })).toContainText('Revoked');
    const lock = page.getByTestId('admin.lock');
    await expect(lock).toContainText('Locked until an admin unlocks it');
    await expect(lock).toContainText('…e042, open: unlocking needs a second admin');
    await expect(lock).toContainText('5');
    await expect(page.getByTestId('admin.recovery-codes')).toHaveText('Unused: 6');
  });

  test('an expired invite and a missing second factor are said on the page', async ({ page }) => {
    await open(page, `/access/admins/${EXPIRED_ID}`);
    await expect(page.getByTestId('admin.invite')).toHaveText('Invite expired');
    await page.goto(`/access/admins/${THIRD_ADMIN_ID}`);
    await expect(page.getByTestId('admin.mfa-banner')).toContainText('No second factor');
  });

  test('an admin who does not exist says so', async ({ page }) => {
    await open(page, `/access/admins/${MISSING_ID}`);
    await expect(page.getByTestId('admin.not-found')).toContainText("This admin doesn't exist.");
    await page.getByTestId('admin.back').click();
    await expect(page).toHaveURL(/\/access\/admins$/);
  });
});

test.describe('admins accessibility', () => {
  const paths = [
    '/access/admins',
    `/access/admins/${OTHER_ADMIN_ID}`,
    `/access/admins/${OTHER_ADMIN_ID}?tab=security`,
  ];
  for (const path of paths) {
    for (const theme of ['light', 'dark'] as const) {
      test(`${path} has no violations in the ${theme} theme`, async ({ page }) => {
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: 900 });
          await open(page, path, {}, { theme });
          expect(await violations(page)).toEqual([]);
        }
      });
    }
  }
});
