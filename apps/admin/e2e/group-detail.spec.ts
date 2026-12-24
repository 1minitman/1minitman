import { expect, test, type Page } from '@playwright/test';
import { WIDTHS, violations } from './support/axe';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import {
  BAYO,
  CHI,
  CLUB,
  GONE,
  KEMI,
  MISSING,
  QUIET,
  TOLU,
  answerGroupDetail,
} from './support/group-detail';
import { WAITING, answerGroups } from './support/groups';
import { mockSystem } from './support/shell';

// Admin spec A18 `/engagement/groups/:id` (MOD-12-ADM-02, P-0896; TRX-671; coordinator rulings of
// 24 Dec 2026): the group's info, owner rules, counts (never a message, AD-11) and members with
// tier from `GET /admin/v1/groups/{id}/members`; the list's actions; Transfer to an active admin
// chosen from the group's own (disabled, with why, when there is none), one owner after it; Remove
// a member other than the owner; each with a reason and an Idempotency-Key; refusals said plainly.

const MODERATOR = ['groups.moderate'];

const open = async (
  page: Page,
  id = CLUB,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  theme?: 'light' | 'dark',
) => {
  await page.addInitScript((value) => {
    if (value) localStorage.setItem('mm-theme', value);
  }, theme);
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: MODERATOR, ...initial });
  answerGroups(console);
  answerGroupDetail(console);
  await page.goto(`/engagement/groups/${id}`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};

const memberRow = (page: Page, name: string) =>
  page
    .getByTestId('group.members')
    .getByRole('row')
    .filter({ has: page.getByTestId('group.member_name').getByText(name, { exact: true }) });

test.describe('the group detail (A18, P-0896)', () => {
  test('info, rules, counts and members with tier; owner first; never a message', async ({
    page,
  }) => {
    await open(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Lagos Book Club');
    await expect(page.getByRole('link', { name: 'Groups' }).first()).toBeVisible();
    await expect(page.getByTestId('group.status')).toHaveText('Active');
    await expect(page.getByTestId('group.owner')).toContainText('Tolu');
    await expect(page.getByTestId('group.owner')).toContainText('Classic');
    await expect(page.getByTestId('group.city')).toHaveText('Lagos');
    await expect(page.getByTestId('group.topic')).toHaveText('books');
    await expect(page.getByTestId('group.rules').getByRole('listitem')).toHaveText([
      'Be kind',
      'No selling',
    ]);
    await expect(page.getByTestId('group.count_by_role')).toHaveText(
      'Owner 1 · Admins 2 · Members 2',
    );
    await expect(page.getByTestId('group.count_by_status')).toHaveText(
      'Active 5 · Asked to join 1 · Left 1',
    );
    await expect(page.getByTestId('group.count_flagged')).toHaveText('2');
    await expect(page.getByTestId('group.count_reports')).toHaveText('1');
    await expect(page.getByTestId('group.count_events')).toHaveText('3');
    await expect(page.getByTestId('group.member_name')).toHaveText([
      'Tolu',
      'Chi',
      'Bayo',
      'Kemi',
      `Deleted member (…${GONE.slice(-8)})`,
      'Dayo',
      'Efe',
    ]);
    await expect(memberRow(page, 'Bayo').getByTestId('group.member_tier')).toHaveText('Super');
    await expect(memberRow(page, 'Efe').getByTestId('group.member_status')).toHaveText(
      'Asked to join',
    );
    // Only active members other than the owner can be removed.
    await expect(memberRow(page, 'Tolu').getByRole('button')).toHaveCount(0);
    await expect(memberRow(page, 'Dayo').getByRole('button')).toHaveCount(0);
    await expect(memberRow(page, 'Kemi').getByTestId('groups.action.remove-member')).toBeVisible();
    // The group's own actions: pause, keep-and-dismiss (it has a report), remove, transfer.
    await expect(page.getByTestId('groups.action.pause')).toBeVisible();
    await expect(page.getByTestId('groups.action.dismiss-reports')).toBeVisible();
    await expect(page.getByTestId('groups.action.rename')).toBeDisabled();
    await expect(page.locator('main')).toContainText(
      'Messages are never shown here; only the count of flagged ones.',
    );
    expect(await violations(page)).toEqual([]);
  });

  test('the role filter asks the API for that role', async ({ page }) => {
    const console = await open(page);
    await page.getByTestId('group.member_filter').getByRole('button', { name: 'Admins' }).click();
    await expect(page.getByTestId('group.member_name')).toHaveText(['Chi', 'Bayo']);
    const asked = console.state.calls
      .filter((call) => call.method === 'GET' && call.path === `/admin/v1/groups/${CLUB}/members`)
      .map((call) => call.query);
    expect(asked).toContain('role=admin');
  });

  test('transfer: an active admin and a reason; one owner after it; one key', async ({ page }) => {
    const console = await open(page);
    await page.getByTestId('groups.action.transfer').click();
    const choices = page.getByTestId('groups.transfer_to').locator('option');
    await expect(choices).toHaveText(['Choose an admin of the group', 'Chi', 'Bayo']);
    await page.getByTestId('groups.transfer_confirm').click();
    await expect(page.getByText('Choose the admin who becomes the owner.')).toBeVisible();
    await expect(page.getByText('Write a reason (5 to 2,000 characters).')).toBeVisible();
    await page.getByTestId('groups.transfer_to').selectOption({ label: 'Bayo' });
    await page.getByTestId('groups.member_reason').fill('Owner asked to step down');
    await page.getByTestId('groups.transfer_confirm').click();
    await expect(page.getByText('Lagos Book Club now belongs to Bayo.')).toBeVisible();
    await expect(page.getByTestId('group.owner')).toContainText('Bayo');
    await expect(memberRow(page, 'Bayo').getByTestId('group.member_role')).toHaveText('Owner');
    await expect(memberRow(page, 'Tolu').getByTestId('group.member_role')).toHaveText('Admin');
    await expect(page.getByTestId('group.member_role').filter({ hasText: /^Owner$/ })).toHaveCount(
      1,
    );
    expect(console.sent(`POST /admin/v1/groups/${CLUB}/transfer`)).toEqual([
      { reason: 'Owner asked to step down', user_id: BAYO },
    ]);
    expect(console.keys(`POST /admin/v1/groups/${CLUB}/transfer`)).toEqual([expect.any(String)]);
    expect(TOLU).toBeTruthy();
  });

  test('transfer to someone no longer an admin (409) is said plainly and the group refreshes', async ({
    page,
  }) => {
    await open(page);
    await page.getByTestId('groups.action.transfer').click();
    await page.getByTestId('groups.transfer_to').selectOption({ label: 'Chi' });
    await page.getByTestId('groups.member_reason').fill('Owner asked to step down');
    await page.getByTestId('groups.transfer_confirm').click();
    await expect(
      page.getByText(
        'That member is no longer an active admin of the group. The group is updated.',
      ),
    ).toBeVisible();
    await expect(memberRow(page, 'Chi').getByTestId('group.member_role')).toHaveText('Member');
    await expect(page.getByTestId('group.owner')).toContainText('Tolu');
  });

  test('no active admin: Transfer is disabled and says why', async ({ page }) => {
    const console = await open(page, QUIET);
    await expect(page.getByTestId('groups.action.transfer')).toBeDisabled();
    await expect(page.getByTestId('group.transfer_none')).toHaveText(
      'Transfer needs an active admin of the group. This group has none.',
    );
    await expect(page.getByTestId('group.no_rules')).toHaveText('The owner has set no rules.');
    await expect(page.getByTestId('groups.action.dismiss-reports')).toHaveCount(0);
    expect(console.sent(`POST /admin/v1/groups/${QUIET}/transfer`)).toHaveLength(0);
  });

  test('remove a member with a reason; the owner refused (409) is said plainly', async ({
    page,
  }) => {
    const console = await open(page);
    await memberRow(page, 'Chi').getByTestId('groups.action.remove-member').click();
    await expect(page.getByTestId('groups.remove_member_dialog')).toContainText(
      'Chi leaves Lagos Book Club.',
    );
    await page.getByTestId('groups.member_reason').fill('Spamming the group');
    await page.getByTestId('groups.remove_member_confirm').click();
    await expect(page.getByText('Chi is removed from Lagos Book Club.')).toBeVisible();
    await expect(memberRow(page, 'Chi').getByTestId('group.member_status')).toHaveText('Removed');
    expect(console.sent(`POST /admin/v1/groups/${CLUB}/members/${CHI}/remove`)).toEqual([
      { reason: 'Spamming the group' },
    ]);
    await memberRow(page, 'Kemi').getByTestId('groups.action.remove-member').click();
    await page.getByTestId('groups.member_reason').fill('Spamming the group');
    await page.getByTestId('groups.remove_member_confirm').click();
    await expect(
      page.getByText('The owner cannot be removed. Transfer the group first.'),
    ).toBeVisible();
    expect(console.keys(`POST /admin/v1/groups/${CLUB}/members/${KEMI}/remove`)).toHaveLength(1);
  });

  test("the group's own actions work here as on the list", async ({ page }) => {
    const console = await open(page);
    await page.getByTestId('groups.action.pause').click();
    await page.getByTestId('groups.reason').fill('Checked against the rules');
    await page.getByTestId('groups.confirm').click();
    await expect(page.getByText('Lagos Book Club is paused.')).toBeVisible();
    await expect(page.getByTestId('group.status')).toHaveText('Paused');
    expect(console.sent(`POST /admin/v1/groups/${CLUB}/pause`)).toHaveLength(1);
  });

  test('an unknown group or one outside the scope reads "Group not found"', async ({ page }) => {
    await open(page, MISSING);
    await expect(page.getByTestId('group.not_found')).toContainText(
      'Group not found, or outside your scope.',
    );
  });

  test("the list's group name opens its detail", async ({ page }) => {
    await mockSystem(page);
    const console = await fakeConsoleApi(page, { permissions: MODERATOR });
    answerGroups(console);
    answerGroupDetail(console);
    await page.goto('/engagement/groups');
    await page.getByRole('link', { name: 'Lagos Book Club' }).click();
    await expect(page).toHaveURL(`/engagement/groups/${WAITING}`);
  });
});

test.describe('group detail accessibility', () => {
  for (const theme of ['light', 'dark'] as const) {
    test(`/engagement/groups/:id has no violations in the ${theme} theme`, async ({ page }) => {
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 900 });
        await open(page, CLUB, {}, theme);
        await expect(page.getByTestId('group.members')).toBeVisible();
        expect(await violations(page)).toEqual([]);
      }
    });
  }
});
