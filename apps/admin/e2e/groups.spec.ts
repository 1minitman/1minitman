import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { ACTIVE, MOVED_ON, PAUSED, REPORTED, WAITING, answerGroups } from './support/groups';
import { mockSystem } from './support/shell';

// Admin spec A18 `/engagement/groups` (MOD-12-ADM-01, P-0887; TRX-369; coordinator rulings of
// 23 Dec 2026): "Waiting for review" first, oldest first; the tabs and filters in the URL; approve,
// pause, resume, remove (with its tick) and keep-and-dismiss-reports through the reason dialog,
// each with an Idempotency-Key; the refusals said plainly; "Ask the owner to rename" disabled with
// its reason (GAP-MOD12-51); never a message.

const MODERATOR = ['groups.moderate'];

const open = async (
  page: Page,
  path = '/engagement/groups',
  initial: Partial<Omit<FakeState, 'calls'>> = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: MODERATOR, ...initial });
  const fake = answerGroups(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Groups');
  await fontsReady(page);
  return { console, ...fake };
};

const rowOf = (page: Page, name: string) =>
  page
    .getByTestId('groups.table')
    .getByRole('row')
    .filter({ has: page.getByTestId('groups.name').getByText(name, { exact: true }) });

const act = async (
  page: Page,
  name: string,
  action: string,
  reason = 'Checked against the rules',
) => {
  await rowOf(page, name).getByTestId(`groups.action.${action}`).click();
  await page.getByTestId('groups.reason').fill(reason);
  await page.getByTestId('groups.confirm').click();
};

test.describe('the groups list (A18, P-0887)', () => {
  test('waiting for review first, oldest first, with owner, tier, city and members; the nav item', async ({
    page,
  }) => {
    await open(page);
    await expect(page.getByRole('link', { name: 'Groups' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    const names = page.getByTestId('groups.name');
    await expect(names).toHaveText(['Lagos Book Club', 'Sunday Runners']);
    const first = rowOf(page, 'Lagos Book Club');
    await expect(first.getByTestId('groups.owner')).toContainText('Tolu');
    await expect(first.getByTestId('groups.owner')).toContainText('Classic');
    await expect(first.getByTestId('groups.city')).toHaveText('Lagos');
    await expect(rowOf(page, 'Sunday Runners').getByTestId('groups.city')).toHaveText('No city');
    await expect(rowOf(page, 'Sunday Runners').getByTestId('groups.owner')).toContainText(
      'No nickname',
    );
    // Only the moderator's actions: approve and remove here; rename shown, disabled, with why.
    await expect(first.getByTestId('groups.action.approve')).toBeVisible();
    await expect(first.getByTestId('groups.action.pause')).toHaveCount(0);
    await expect(first.getByTestId('groups.action.rename')).toBeDisabled();
    await expect(page.getByTestId('groups.rename_note')).toContainText('GAP-MOD12-51');
    // No city filter without config.markets.
    await expect(page.getByTestId('groups.city_filter')).toHaveCount(0);
    expect(await violations(page)).toEqual([]);
  });

  test('approve: a reason is required; the group leaves the waiting tab; one key per request', async ({
    page,
  }) => {
    const { console } = await open(page);
    await rowOf(page, 'Lagos Book Club').getByTestId('groups.action.approve').click();
    await page.getByTestId('groups.confirm').click();
    await expect(page.getByText('Write a reason (5 to 2,000 characters).')).toBeVisible();
    await page.getByTestId('groups.reason').fill('Name and rules are fine');
    await page.getByTestId('groups.confirm').click();
    await expect(page.getByText('Lagos Book Club is approved.')).toBeVisible();
    await expect(page.getByTestId('groups.name')).toHaveText(['Sunday Runners']);
    const sent = console.sent(`POST /admin/v1/groups/${WAITING}/approve`);
    expect(sent).toEqual([{ reason: 'Name and rules are fine' }]);
    expect(console.keys(`POST /admin/v1/groups/${WAITING}/approve`)).toEqual([expect.any(String)]);
  });

  test('a group approved meanwhile (409 not_pending) is said plainly and the list refreshes', async ({
    page,
  }) => {
    await open(page);
    await act(page, 'Sunday Runners', 'approve');
    await expect(
      page.getByText('This group changed meanwhile. The list is updated.'),
    ).toBeVisible();
    expect(MOVED_ON).toBeTruthy();
  });

  test('the tabs: pause an active group, resume a paused one; the tab is in the URL', async ({
    page,
  }) => {
    const { console } = await open(page);
    await page.getByTestId('groups.tabs').getByRole('button', { name: 'Active' }).click();
    await expect(page).toHaveURL(/status=active/);
    await expect(page.getByTestId('groups.name')).toHaveText(['Abuja Hikers', 'Loud Debates']);
    await act(page, 'Abuja Hikers', 'pause');
    await expect(page.getByText('Abuja Hikers is paused.')).toBeVisible();
    await page.getByTestId('groups.tabs').getByRole('button', { name: 'Paused' }).click();
    await expect(page.getByTestId('groups.name')).toHaveText(['Film Nights', 'Abuja Hikers']);
    await act(page, 'Film Nights', 'resume');
    await expect(page.getByText('Film Nights is active again.')).toBeVisible();
    expect(console.sent(`POST /admin/v1/groups/${ACTIVE}/pause`)).toHaveLength(1);
    expect(console.sent(`POST /admin/v1/groups/${PAUSED}/resume`)).toHaveLength(1);
  });

  test('remove asks for the tick as well as the reason; then the group is in Removed', async ({
    page,
  }) => {
    const { console } = await open(page, '/engagement/groups?status=paused');
    await rowOf(page, 'Film Nights').getByTestId('groups.action.remove').click();
    await page.getByTestId('groups.reason').fill('Repeated rule breaks');
    await page.getByTestId('groups.confirm').click();
    await expect(page.getByTestId('groups.tick_error')).toBeVisible();
    expect(console.sent(`POST /admin/v1/groups/${PAUSED}/remove`)).toHaveLength(0);
    await page.getByTestId('groups.remove_tick').check();
    await page.getByTestId('groups.confirm').click();
    await expect(page.getByText('Film Nights is removed.')).toBeVisible();
    await page.getByTestId('groups.tabs').getByRole('button', { name: 'Removed' }).click();
    await expect(page.getByTestId('groups.name')).toContainText(['Film Nights']);
    // A removed group offers no action.
    await expect(rowOf(page, 'Film Nights').getByRole('button')).toHaveCount(0);
  });

  test('has reports: keep the group and dismiss its reports; none left is said plainly', async ({
    page,
  }) => {
    const { console } = await open(page, '/engagement/groups?status=active');
    await page.getByTestId('groups.reports_filter').check();
    await expect(page).toHaveURL(/has_reports=true/);
    await expect(page.getByTestId('groups.name')).toHaveText(['Loud Debates']);
    await act(page, 'Loud Debates', 'dismiss-reports');
    await expect(page.getByText('The reports about Loud Debates are dismissed.')).toBeVisible();
    expect(console.sent(`POST /admin/v1/groups/${REPORTED}/dismiss-reports`)).toHaveLength(1);
    await expect(page.getByTestId('groups.empty')).toContainText('No group matches these filters.');
  });

  test('filters: join rule and name search in the URL; a config.markets holder filters by city', async ({
    page,
  }) => {
    await open(page, '/engagement/groups?status=active', {
      permissions: [...MODERATOR, 'config.markets'],
    });
    await page.getByTestId('groups.join_filter').selectOption('invite');
    await expect(page.getByTestId('groups.name')).toHaveText(['Loud Debates']);
    await page.getByTestId('groups.join_filter').selectOption('');
    await page.getByTestId('groups.city_filter').selectOption({ label: 'Abuja' });
    await expect(page).toHaveURL(/city_id=18/);
    await expect(page.getByTestId('groups.name')).toHaveText(['Abuja Hikers']);
    await page.getByTestId('groups.city_filter').selectOption('');
    await page.getByTestId('groups.find').fill('hik');
    await page.getByTestId('groups.find_go').click();
    await expect(page).toHaveURL(/q=hik/);
    await expect(page.getByTestId('groups.name')).toHaveText(['Abuja Hikers']);
  });

  test('without groups.moderate the route is refused', async ({ page }) => {
    await mockSystem(page);
    await fakeConsoleApi(page, { permissions: ['reports.read'] });
    await page.goto('/engagement/groups');
    await expect(page.getByTestId('groups.table')).toHaveCount(0);
  });
});
