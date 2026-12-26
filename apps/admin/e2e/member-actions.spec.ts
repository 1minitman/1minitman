import { expect, test, type Page } from '@playwright/test';
import { answerApprovals } from './support/approvals';
import { WIDTHS, violations } from './support/axe';
import { fakeConsoleApi, problem, type FakeConsole, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { M360, answerMember360, answerMemberActions } from './support/member360';
import { answerMembers } from './support/members';
import { answerRbac } from './support/rbac';
import { mockSystem } from './support/shell';

// Admin spec A11 (MOD-05-ADM-03, P-0690): the Actions menu of `/members/{id}` and its dialogs.

const SANCTIONER = [
  'users.read',
  'users.restrict',
  'users.suspend',
  'users.ban',
  'sessions.revoke',
];

const open = async (page: Page, initial: Partial<Omit<FakeState, 'calls'>> = {}) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: SANCTIONER, ...initial });
  answerRbac(console);
  answerApprovals(console);
  answerMembers(console);
  answerMember360(console);
  answerMemberActions(console);
  await page.goto(`/members/${M360}`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};

/** The reads of the member's header and overview (`['members', '360', id]`). */
const memberReads = (console: FakeConsole) =>
  console.state.calls.filter(
    (call) => call.method === 'GET' && call.path === `/admin/v1/members/${M360}`,
  ).length;

const reasonOptions = async (page: Page) =>
  page.getByTestId('member_actions.reason_code').locator('option').allTextContents();

test.describe('member actions (A11)', () => {
  test('the menu lists only what the admin holds', async ({ page }) => {
    await open(page, { permissions: ['users.read', 'sessions.revoke'] });
    await page.getByTestId('member_actions.open').click();
    await expect(page.getByTestId('member_actions.revoke_sessions')).toBeVisible();
    await expect(page.getByTestId('member_actions.restrict')).toHaveCount(0);
    await expect(page.getByTestId('member_actions.ban')).toHaveCount(0);
  });

  test('Escape closes the open list and puts focus back on Actions (P-1080 (TRX-856))', async ({
    page,
  }) => {
    await open(page, { permissions: ['users.read', 'sessions.revoke'] });
    const opener = page.getByTestId('member_actions.open');
    await opener.focus();
    await page.keyboard.press('Enter');
    await expect(opener).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('member_actions.revoke_sessions')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(opener).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByTestId('member_actions.revoke_sessions')).toHaveCount(0);
    await expect(opener).toBeFocused();
  });

  test('rule 15: an under-18 reason is offered in the Ban dialog only', async ({ page }) => {
    await open(page);
    await page.getByTestId('member_actions.open').click();
    await page.getByTestId('member_actions.restrict').click();
    await expect.poll(() => reasonOptions(page)).toContain('harassment');
    expect(await reasonOptions(page)).not.toContain('minor');
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.getByTestId('member_actions.open').click();
    await page.getByTestId('member_actions.ban').click();
    await expect.poll(() => reasonOptions(page)).toContain('minor');
  });

  test('restrict sends the reason code, scope, duration and reason with an Idempotency-Key', async ({
    page,
  }) => {
    const console = await open(page);
    await page.getByTestId('member_actions.open').click();
    await page.getByTestId('member_actions.restrict').click();
    await expect.poll(() => reasonOptions(page)).toContain('harassment');
    await page.getByTestId('member_actions.reason_code').selectOption('harassment');
    await expect(page.getByTestId('member_actions.message_key')).toContainText(
      'sanction.harassment',
    );
    await page.getByTestId('member_actions.scope-discovery').uncheck();
    await page.getByTestId('member_actions.duration').selectOption('24');
    await page.getByRole('textbox', { name: /Reason/ }).fill('Repeated abusive messages');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Restrict' }).click();
    await expect(page.getByText('Restrict: done.')).toBeVisible();
    expect(console.sent(`POST /admin/v1/members/${M360}/restrictions`)).toEqual([
      {
        reason_code: 'harassment',
        scope: ['new_conversations', 'direct_specs', 'group_posts', 'spotlight'],
        duration_hours: 24,
        reason: 'Repeated abusive messages',
      },
    ]);
    expect(console.keys(`POST /admin/v1/members/${M360}/restrictions`)[0]).toBeTruthy();
  });

  test('a ban is sent for approval and says so', async ({ page }) => {
    const console = await open(page);
    await page.getByTestId('member_actions.open').click();
    await page.getByTestId('member_actions.ban').click();
    await expect.poll(() => reasonOptions(page)).toContain('minor');
    await page.getByTestId('member_actions.reason_code').selectOption('minor');
    await page.getByRole('textbox', { name: /Reason/ }).fill('Under-18 confirmed by the age check');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Send for approval' }).click();
    await expect(page.getByText('Sent for approval.', { exact: false })).toBeVisible();
    expect(console.sent(`POST /admin/v1/members/${M360}/bans`)).toEqual([
      { reason_code: 'minor', reason: 'Under-18 confirmed by the age check' },
    ]);
  });

  test('P-1016: A5 a restriction refused as illegal_state closes the dialog and reads the member again', async ({
    page,
  }) => {
    const console = await open(page);
    console.answer(`POST /admin/v1/members/${M360}/restrictions`, () =>
      problem(409, 'illegal_state'),
    );
    await page.getByTestId('member_actions.open').click();
    await page.getByTestId('member_actions.restrict').click();
    await expect.poll(() => reasonOptions(page)).toContain('harassment');
    await page.getByTestId('member_actions.reason_code').selectOption('harassment');
    await page.getByRole('textbox', { name: /Reason/ }).fill('Repeated abusive messages');
    await console.settled();
    const before = memberReads(console);
    await page.getByRole('alertdialog').getByRole('button', { name: 'Restrict' }).click();
    await expect(
      page.getByText('That has already changed. Refresh to see where it stands now.'),
    ).toBeVisible();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect.poll(() => memberReads(console)).toBeGreaterThan(before);
    expect(console.sent(`POST /admin/v1/members/${M360}/restrictions`)).toHaveLength(1);
  });

  test('P-1016: A5 a ban refused as not_found closes the dialog and reads the member again', async ({
    page,
  }) => {
    const console = await open(page);
    console.answer(`POST /admin/v1/members/${M360}/bans`, () => problem(404, 'not_found'));
    await page.getByTestId('member_actions.open').click();
    await page.getByTestId('member_actions.ban').click();
    await expect.poll(() => reasonOptions(page)).toContain('minor');
    await page.getByTestId('member_actions.reason_code').selectOption('minor');
    await page.getByRole('textbox', { name: /Reason/ }).fill('Under-18 confirmed by the age check');
    await console.settled();
    const before = memberReads(console);
    await page.getByRole('alertdialog').getByRole('button', { name: 'Send for approval' }).click();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect.poll(() => memberReads(console)).toBeGreaterThan(before);
    await expect(page.getByTestId('rbac.sent')).toHaveCount(0);
    expect(console.sent(`POST /admin/v1/members/${M360}/bans`)).toHaveLength(1);
  });

  test('P-1016: A11 a restriction with no reason code says so and sends nothing', async ({
    page,
  }) => {
    const console = await open(page);
    await page.getByTestId('member_actions.open').click();
    await page.getByTestId('member_actions.restrict').click();
    await expect.poll(() => reasonOptions(page)).toContain('harassment');
    await page.getByRole('textbox', { name: /Reason/ }).fill('Repeated abusive messages');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Restrict' }).click();
    await expect(page.getByText('Choose a reason first.')).toBeVisible();
    await expect(page.getByRole('alertdialog')).toBeVisible();
    expect(console.sent(`POST /admin/v1/members/${M360}/restrictions`)).toEqual([]);
  });

  test('P-1016: A11 a credit with no credit reason, and a grant with no plan, say so and send nothing', async ({
    page,
  }) => {
    const console = await open(page, { permissions: [...SANCTIONER, 'entitlements.grant'] });
    const dialog = page.getByRole('alertdialog');
    await page.getByTestId('member_actions.open').click();
    await page.getByTestId('member_actions.credit').click();
    await dialog.getByRole('spinbutton', { name: /Paid days to credit back/ }).fill('7');
    await dialog.getByRole('textbox', { name: /Reason/ }).fill('Paid days lost to the outage');
    await dialog.getByRole('button', { name: 'Credit paid days' }).click();
    await expect(page.getByText('Choose why the days are credited.')).toBeVisible();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();

    await page.getByTestId('member_actions.open').click();
    await page.getByTestId('member_actions.grant').click();
    await dialog.getByLabel(/Ends on/).fill('2027-01-31');
    await dialog.getByRole('textbox', { name: /Reason/ }).fill('Comp plan for the beta testers');
    await dialog.getByRole('button', { name: 'Grant a comp plan' }).click();
    await expect(page.getByText('Choose the plan.')).toBeVisible();
    await expect(dialog).toBeVisible();
    expect(console.sent(`POST /admin/v1/members/${M360}/credits`)).toEqual([]);
    expect(console.sent(`POST /admin/v1/members/${M360}/grants`)).toEqual([]);
  });

  test('below 1024 px the record is read-only except Revoke sessions', async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 900 });
    await open(page);
    await page.getByTestId('member_actions.open').click();
    await expect(page.getByTestId('member_actions.revoke_sessions')).toBeVisible();
    await expect(page.getByTestId('member_actions.restrict')).toHaveCount(0);
  });

  test('no axe violations with the menu open, at every width', async ({ page }) => {
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 900 });
      await open(page);
      await page.getByTestId('member_actions.open').click();
      expect(await violations(page)).toEqual([]);
    }
  });
});
