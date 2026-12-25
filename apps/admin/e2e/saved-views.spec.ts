import { expect, test, type Page } from '@playwright/test';
import { answerApprovals } from './support/approvals';
import { WIDTHS, violations } from './support/axe';
import { BREAK_GLASS_ROLE, fakeConsoleApi, problem, roleIdOf } from './support/console-api';
import { fontsReady } from './support/fonts';
import { ADA_EMAIL, answerMembers } from './support/members';
import { answerRbac } from './support/rbac';
import { SHARED_VIEW_ID, answerSavedViews } from './support/saved-views';
import { mockSystem } from './support/shell';

// A09's saved views (P-0693, TRX-470) on `/members`.

/** The page, the fake API and its store of views (a test may change a view behind the page). */
const openWithViews = async (
  page: Page,
  path = '/members',
  views: Parameters<typeof answerSavedViews>[1] = [],
  roleKeys = ['super_admin'],
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: ['users.read'], roleKeys });
  answerRbac(console);
  answerApprovals(console);
  answerMembers(console);
  const store = answerSavedViews(console, views);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return { console, store };
};
const open = async (...args: Parameters<typeof openWithViews>) =>
  (await openWithViews(...args)).console;

const CHANGED =
  'This view changed or was removed meanwhile. The list has been read again: check it, then try again.';
const listReads = (console: Awaited<ReturnType<typeof open>>) =>
  console.state.calls.filter(
    (call) => call.method === 'GET' && call.path === '/admin/v1/saved-views',
  ).length;

const saveAs = async (page: Page, name: string) => {
  await page.getByTestId('saved_views.save').click();
  await page.getByTestId('saved_views.name').fill(name);
  await page.getByRole('alertdialog').getByRole('button', { name: 'Save view' }).click();
  await expect(page.getByText(`Saved “${name}”.`)).toBeVisible();
};

test.describe('saved views (A09)', () => {
  test('saves the filters and sort shown, under a name, with an Idempotency-Key', async ({
    page,
  }) => {
    const console = await open(page, '/members?status=active,suspended&order=asc');
    await saveAs(page, 'Active and suspended');
    expect(console.sent('POST /admin/v1/saved-views')).toEqual([
      {
        module: 'A09',
        name: 'Active and suspended',
        query: 'order=asc&status=active%2Csuspended',
        columns: [],
        shared_role_id: null,
      },
    ]);
    expect(console.keys('POST /admin/v1/saved-views')[0]).toBeTruthy();
    await expect(page.getByTestId('saved_views.select')).toHaveValue(/ffffffffff01$/);
  });

  test('never saves a full email or phone search (GAP-MOD05-18)', async ({ page }) => {
    const console = await open(page, '/members?verified=true');
    await page.getByRole('searchbox', { name: 'Search members' }).fill(ADA_EMAIL);
    await expect
      .poll(() => console.state.calls.some((call) => call.query.includes('verified=true')))
      .toBe(true);
    await saveAs(page, 'Verified');
    const [body] = console.sent('POST /admin/v1/saved-views') as { query: string }[];
    expect(body!.query).toBe('verified=true');
    expect(JSON.stringify(console.sent('POST /admin/v1/saved-views'))).not.toContain('@');
  });

  test('choosing a view opens its search; an old view holding an email opens without it', async ({
    page,
  }) => {
    await open(page, '/members', [
      { name: 'Banned', query: 'status=banned' },
      { name: 'Old', query: `q=${encodeURIComponent(ADA_EMAIL)}&verified=false` },
    ]);
    const select = page.getByTestId('saved_views.select');
    await select.selectOption({ label: 'Banned' });
    await expect.poll(() => decodeURIComponent(page.url())).toContain('status=["banned"]');
    await select.selectOption({ label: 'Old' });
    await expect.poll(() => decodeURIComponent(page.url())).toContain('verified="false"');
    expect(page.url()).not.toContain('q=');
    expect(decodeURIComponent(page.url())).not.toContain('@');
  });

  test('a view shared with the admin is applied but read-only', async ({ page }) => {
    await open(page, '/members', [
      { id: SHARED_VIEW_ID, name: 'Team view', query: 'status=restricted', shared: true },
    ]);
    await page.getByTestId('saved_views.select').selectOption({ label: 'Team view' });
    await expect.poll(() => decodeURIComponent(page.url())).toContain('status=["restricted"]');
    await expect(page.getByTestId('saved_views.shared_note')).toBeVisible();
    await expect(page.getByTestId('saved_views.update')).toHaveCount(0);
    await expect(page.getByTestId('saved_views.delete')).toHaveCount(0);
  });

  test('an own view is updated and deleted with If-Match: the version from the list', async ({
    page,
  }) => {
    const console = await open(page, '/members', [{ name: 'Mine', query: 'status=active' }]);
    await page.getByTestId('saved_views.select').selectOption({ label: 'Mine' });
    await expect.poll(() => decodeURIComponent(page.url())).toContain('status=["active"]');
    // Unchanged: nothing to update. Changing the order offers it.
    await expect(page.getByTestId('saved_views.update')).toBeDisabled();
    await page.getByTestId('members.order').selectOption('asc');
    await page.getByTestId('saved_views.update').click();
    await expect(page.getByText('Updated “Mine”.')).toBeVisible();
    const patches = console.state.calls.filter((call) => call.method === 'PATCH');
    expect(patches.map((call) => [call.body, call.ifMatch])).toEqual([
      [{ query: 'order=asc&status=active' }, '"1000001"'],
    ]);
    expect(patches[0]!.idempotencyKey).toBeTruthy();

    // Delete asks first, then sends the version the list now answers.
    await page.getByTestId('saved_views.delete').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete view' }).click();
    await expect(page.getByText('Deleted “Mine”.')).toBeVisible();
    expect(
      console.state.calls.filter((call) => call.method === 'DELETE').map((call) => call.ifMatch),
    ).toEqual(['"1000002"']);
    await expect(page.getByTestId('saved_views.select')).toHaveValue('');
    await expect(page.getByTestId('saved_views.select').locator('option')).toHaveCount(1);
  });

  test('sharing (P-0700): the dialog offers each held role but break-glass; a shared save sends its id; Only me sends null', async ({
    page,
  }) => {
    const console = await open(
      page,
      '/members?status=active',
      [],
      ['moderator', 'support', BREAK_GLASS_ROLE],
    );
    await page.getByTestId('saved_views.save').click();
    const share = page.getByTestId('saved_views.share_with');
    await expect(share.locator('option')).toHaveText(['Only me', 'moderator', 'support']);
    await expect(share).toHaveValue('');
    await page.getByTestId('saved_views.name').fill('Team view');
    await share.selectOption({ label: 'support' });
    await page.getByRole('alertdialog').getByRole('button', { name: 'Save view' }).click();
    await expect(page.getByText('Saved “Team view”.')).toBeVisible();
    await expect(page.getByTestId('saved_views.shared_with')).toHaveText('Shared with support');
    // The dialog opens on "Only me" again.
    await saveAs(page, 'Just mine');
    expect(
      console
        .sent('POST /admin/v1/saved-views')
        .map((body) => (body as { shared_role_id: unknown }).shared_role_id),
    ).toEqual([roleIdOf('support'), null]);
    await expect(page.getByTestId('saved_views.shared_with')).toHaveCount(0);
    await expect(page.getByTestId('saved_views.stop_sharing')).toHaveCount(0);
  });

  test('stop sharing (P-0700): a PATCH of shared_role_id null with If-Match, also for a role no longer held; an update keeps the share', async ({
    page,
  }) => {
    const console = await open(page, '/members', [
      { name: 'Held', query: 'status=active', shared_role_id: roleIdOf('super_admin') },
      // P-0723: a role the owner no longer holds; the API says the share is paused.
      {
        name: 'Gone',
        query: 'status=banned',
        shared_role_id: roleIdOf('old_team'),
        share_active: false,
      },
    ]);
    const select = page.getByTestId('saved_views.select');
    await select.selectOption({ label: 'Held' });
    await expect(page.getByTestId('saved_views.shared_with')).toHaveText('Shared with super_admin');
    // Updating the filters sends the query only, so the share stays.
    await page.getByTestId('members.order').selectOption('asc');
    await page.getByTestId('saved_views.update').click();
    await expect(page.getByText('Updated “Held”.')).toBeVisible();
    await expect(page.getByTestId('saved_views.shared_with')).toHaveText('Shared with super_admin');

    await select.selectOption({ label: 'Gone' });
    await expect(page.getByTestId('saved_views.shared_with')).toHaveText(
      "Not shared while you don't hold its role",
    );
    await page.getByTestId('saved_views.stop_sharing').click();
    await expect(page.getByText('“Gone” is now only yours.')).toBeVisible();
    await expect(page.getByTestId('saved_views.shared_with')).toHaveCount(0);
    const patches = console.state.calls.filter((call) => call.method === 'PATCH');
    expect(patches.map((call) => [call.path.slice(-2), call.body, call.ifMatch])).toEqual([
      ['00', { query: 'order=asc&status=active' }, '"1000001"'],
      ['01', { shared_role_id: null }, '"1000002"'],
    ]);
  });

  test('P-1016: A6 an update refused as stale (412) says so, reads the list again, then goes with the new version', async ({
    page,
  }) => {
    const { console, store } = await openWithViews(page, '/members', [
      { name: 'Mine', query: 'status=active' },
    ]);
    await page.getByTestId('saved_views.select').selectOption({ label: 'Mine' });
    await expect.poll(() => decodeURIComponent(page.url())).toContain('status=["active"]');
    await page.getByTestId('members.order').selectOption('asc');
    // Another tab renamed the view: its version moved on behind this page.
    store[0]!.version = '2000000';
    await console.settled();
    const before = listReads(console);
    await page.getByTestId('saved_views.update').click();
    await expect(page.getByText(CHANGED)).toBeVisible();
    await expect.poll(() => listReads(console)).toBeGreaterThan(before);
    // The list read again carries the new version, so the next press is not refused the same way.
    await page.getByTestId('saved_views.update').click();
    await expect(page.getByText('Updated “Mine”.')).toBeVisible();
    expect(
      console.state.calls.filter((call) => call.method === 'PATCH').map((call) => call.ifMatch),
    ).toEqual(['"1000001"', '"2000000"']);
  });

  test('P-1016: A6 deleting a view removed meanwhile (404) says so and reads the list again', async ({
    page,
  }) => {
    const { console, store } = await openWithViews(page, '/members', [
      { name: 'Mine', query: 'status=active' },
    ]);
    await page.getByTestId('saved_views.select').selectOption({ label: 'Mine' });
    await expect.poll(() => decodeURIComponent(page.url())).toContain('status=["active"]');
    // Removed in another tab.
    store.splice(0, 1);
    await console.settled();
    const before = listReads(console);
    await page.getByTestId('saved_views.delete').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete view' }).click();
    await expect(page.getByText(CHANGED)).toBeVisible();
    // The dialog about a view that is gone closes.
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect.poll(() => listReads(console)).toBeGreaterThan(before);
    await expect(page.getByTestId('saved_views.select').locator('option')).toHaveCount(1);
  });

  test('P-1021: X8 (j) a name already used (409 duplicate) is said on the name; the dialog stays', async ({
    page,
  }) => {
    const console = await open(page, '/members?status=active');
    console.answer('POST /admin/v1/saved-views', () => problem(409, 'duplicate'));
    await page.getByTestId('saved_views.save').click();
    await page.getByTestId('saved_views.name').fill('Active members');
    const dialog = page.getByRole('alertdialog');
    await dialog.getByRole('button', { name: 'Save view' }).click();
    await expect(page.getByTestId('saved_views.name')).toHaveAccessibleDescription(
      /You already have a view with this name\. Choose another\./,
    );
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId('saved_views.name')).toHaveValue('Active members');
    // Typing a new name puts the sentence away.
    await page.getByTestId('saved_views.name').fill('Active members 2');
    await expect(page.getByTestId('saved_views.name')).not.toHaveAccessibleDescription(
      /already have a view/,
    );
  });

  test('no axe violations with the save dialog open, at every width', async ({ page }) => {
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 900 });
      await open(page);
      await page.getByTestId('saved_views.save').click();
      await expect(page.getByRole('alertdialog')).toBeVisible();
      expect(await violations(page)).toEqual([]);
    }
  });
});
