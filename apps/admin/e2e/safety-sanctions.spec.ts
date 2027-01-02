import { expect, test, type Page } from '@playwright/test';
import { answerApprovals } from './support/approvals';
import { violations } from './support/axe';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { answerRbac } from './support/rbac';
import {
  LADDER_APPROVAL,
  REASON_APPROVAL,
  answerSafetySanctions,
} from './support/safety-sanctions';
import { mockSystem } from './support/shell';

// Admin spec A16 `/safety/sanctions` (MOD-09-ADM-03 part b, P-0794; MOD-09 plan rules 26–27;
// TRX-569; coordinator, 22 Dec 2026): the ladder, edited and sent for approval with rule 27 shown
// before sending; the reason codes, added and changed for approval; a key the catalogue lacks is a
// warning (prominent for the member's message); retiring the last active reason of a category
// asks first.

const MANAGER = ['sanctions.manage'];

const open = async (
  page: Page,
  path = '/safety/sanctions',
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  options: { seeded?: boolean; pending?: { ladder?: boolean; reasons?: string[] } } = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: MANAGER, ...initial });
  answerRbac(console);
  answerApprovals(console);
  const fake = answerSafetySanctions(console, options);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return { console, ...fake };
};

const PUT = 'PUT /admin/v1/sanctions/ladder';
const POST = 'POST /admin/v1/sanctions/reasons';
const patch = (code: string) => `PATCH /admin/v1/sanctions/reasons/${code}`;
const category = (page: Page, name: string) => page.getByTestId(`ladder.category.${name}`);
const steps = (page: Page, name: string) => category(page, name).getByTestId('ladder.step');
const row = (page: Page, code: string) =>
  page
    .getByTestId('reasons.table')
    .getByRole('row')
    .filter({ has: page.getByTestId('reasons.code').getByText(code, { exact: true }) });
const ifMatches = (console: { state: FakeState }, method: string) =>
  console.state.calls.filter((call) => call.method === method).map((call) => call.ifMatch);

test.describe('the sanctions ladder (A16, P-0794)', () => {
  test('the ladder tab: every category and its steps; nothing to send yet; the nav item', async ({
    page,
  }) => {
    await open(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sanctions');
    await expect(page.getByRole('link', { name: 'Sanctions' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(page.getByTestId('ladder.form')).toContainText('Version 7.');
    await expect(page.locator('[data-testid^="ladder.category."]')).toHaveCount(11);
    await expect(category(page, 'minor').getByRole('heading')).toContainText('Possible minor');
    await expect(steps(page, 'harass')).toHaveCount(3);
    await expect(steps(page, 'harass').nth(1).getByTestId('ladder.step_action')).toHaveValue(
      'restrict',
    );
    await expect(steps(page, 'harass').nth(1).getByTestId('ladder.step_duration')).toHaveValue(
      '72',
    );
    await expect(
      steps(page, 'harass').nth(1).getByTestId('ladder.scope.new_conversations'),
    ).toBeChecked();
    await expect(category(page, 'harass').getByTestId('ladder.lookback')).toHaveValue('365');
    await expect(category(page, 'minor').getByTestId('ladder.lookback')).toHaveValue('');
    await expect(page.getByTestId('ladder.changed')).toHaveText('Nothing has changed yet.');
    await expect(page.getByTestId('ladder.send')).toBeDisabled();
  });

  test('a change: the whole ladder with If-Match as the version, a reason and a key', async ({
    page,
  }) => {
    const { console } = await open(page);
    const harass = steps(page, 'harass');
    await harass.nth(1).getByTestId('ladder.step_duration').fill('96');
    await harass.nth(1).getByTestId('ladder.scope.direct_specs').check();
    await category(page, 'fake').getByTestId('ladder.add_step').click();
    await steps(page, 'fake').nth(2).getByTestId('ladder.step_action').selectOption('ban');
    await category(page, 'fake').getByTestId('ladder.lookback').fill('');
    await expect(page.getByTestId('ladder.changed')).toHaveText(
      'Changed: Fake profile, Harassment.',
    );
    await expect(category(page, 'harass').getByTestId('ladder.category_changed')).toBeVisible();
    await page.getByTestId('ladder.send').click();
    await expect(page.getByTestId('ladder.send_panel')).toContainText(
      'Write a reason of at least 5 characters.',
    );
    expect(console.sent(PUT)).toEqual([]);
    await page.getByTestId('ladder.reason').fill('Longer first restriction');
    await page.getByTestId('ladder.send').click();
    await expect(page.getByTestId('rbac.sent')).toContainText(`…${LADDER_APPROVAL.slice(-4)}`);
    await expect(page.getByTestId('sanctions.sent_note')).toContainText(
      'It shows here as waiting until a second admin approves or rejects it',
    );
    // P-1204 (GAP-MOD09-93): read again, the ladder says a change is waiting; no second send.
    await expect(page.getByTestId('ladder.waiting')).toContainText(
      'A change to the ladder is waiting for approval',
    );
    await expect(page.getByTestId('ladder.send')).toBeDisabled();
    const [body] = console.sent(PUT) as {
      ladder: { version: number; categories: Record<string, unknown> };
      reason: string;
    }[];
    expect(body?.reason).toBe('Longer first restriction');
    expect(body?.ladder.version).toBe(7);
    expect(Object.keys(body?.ladder.categories ?? {})).toHaveLength(11);
    expect(body?.ladder.categories.harass).toEqual({
      lookback_days: 365,
      steps: [
        { action: 'warn' },
        { action: 'restrict', duration_hours: 96, scope: ['new_conversations', 'direct_specs'] },
        { action: 'ban' },
      ],
    });
    expect(body?.ladder.categories.fake).toEqual({
      lookback_days: null,
      steps: [{ action: 'warn' }, { action: 'suspend' }, { action: 'ban' }],
    });
    expect(ifMatches(console, 'PUT')).toEqual(['"7"']);
    expect(console.keys(PUT)[0]).toMatch(/.+/);
  });

  test('rule 27 before sending: minor is one ban, nothing after a ban, every category a step', async ({
    page,
  }) => {
    const { console } = await open(page);
    await steps(page, 'minor').first().getByTestId('ladder.step_action').selectOption('suspend');
    await expect(category(page, 'minor')).toContainText(
      'A possible minor is always one step: a ban.',
    );
    await steps(page, 'harass').first().getByTestId('ladder.step_down').click();
    await steps(page, 'harass').nth(1).getByTestId('ladder.step_down').click();
    // warn, restrict, ban → restrict, warn, ban → restrict, ban, warn: a step after the ban.
    await expect(steps(page, 'harass').nth(2).getByTestId('ladder.step_problem')).toHaveText(
      'Nothing can follow a ban.',
    );
    for (const _ of [0, 1]) {
      await steps(page, 'money').first().getByTestId('ladder.step_remove').click();
    }
    await expect(category(page, 'money').getByTestId('ladder.no_steps')).toBeVisible();
    await expect(category(page, 'money').getByTestId('ladder.category_problem')).toHaveText(
      'Every category needs at least one step.',
    );
    await expect(page.getByTestId('ladder.problems')).toHaveText(
      'Fix the problems shown above first (3).',
    );
    await expect(page.getByTestId('ladder.send')).toBeDisabled();
    expect(console.sent(PUT)).toEqual([]);
  });

  test('typed numbers: a length and a look-back out of range are said where they are', async ({
    page,
  }) => {
    await open(page);
    await steps(page, 'harass').nth(1).getByTestId('ladder.step_duration').fill('87601');
    await category(page, 'photos').getByTestId('ladder.lookback').fill('2.5');
    await expect(steps(page, 'harass').nth(1)).toContainText(
      'Enter whole hours from 1 to 87,600, or leave it empty.',
    );
    await expect(category(page, 'photos')).toContainText(
      'Enter whole days from 1 to 3,650, or leave it empty.',
    );
    await expect(page.getByTestId('ladder.send')).toBeDisabled();
    // A warning has no length or scope to set.
    await steps(page, 'harass').nth(1).getByTestId('ladder.step_action').selectOption('warn');
    await expect(steps(page, 'harass').nth(1).getByTestId('ladder.step_duration')).toHaveCount(0);
    await expect(steps(page, 'harass').nth(1).getByTestId('ladder.step_scope')).toHaveCount(0);
  });

  test('the seeded ladder: every category but minor says it needs a step; nothing can be sent', async ({
    page,
  }) => {
    await open(page, '/safety/sanctions', {}, { seeded: true });
    await expect(page.getByTestId('ladder.no_steps')).toHaveCount(10);
    await expect(page.getByTestId('ladder.category_problem')).toHaveCount(10);
    await expect(category(page, 'minor').getByTestId('ladder.category_problem')).toHaveCount(0);
    await expect(page.getByTestId('ladder.send')).toBeDisabled();
  });

  test('changed elsewhere meanwhile is 412, and "Load the latest" shows the new version', async ({
    page,
  }) => {
    const { changeElsewhere } = await open(page);
    changeElsewhere();
    await category(page, 'other').getByTestId('ladder.add_step').click();
    await steps(page, 'other').nth(2).getByTestId('ladder.step_action').selectOption('ban');
    await page.getByTestId('ladder.reason').fill('End with a ban');
    await page.getByTestId('ladder.send').click();
    await expect(page.getByTestId('ladder.stale')).toBeVisible();
    await page.getByTestId('ladder.stale').getByRole('button', { name: 'Load the latest' }).click();
    await expect(page.getByTestId('ladder.form')).toContainText('Version 8.');
    await expect(page.getByTestId('ladder.stale')).toHaveCount(0);
  });

  test('has no axe violations in light and dark', async ({ page }) => {
    await open(page);
    expect(await violations(page)).toEqual([]);
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    expect(await violations(page)).toEqual([]);
  });

  test('P-1204: a ladder change already waiting is said, linked, and no second one is sent', async ({
    page,
  }) => {
    const { console } = await open(page, '/safety/sanctions', {}, { pending: { ladder: true } });
    const waiting = page.getByTestId('ladder.waiting');
    await expect(waiting).toContainText('A change to the ladder is waiting for approval');
    await expect(waiting.getByTestId('rbac.view-request')).toHaveAttribute(
      'href',
      `/access/approvals/${LADDER_APPROVAL}`,
    );
    await steps(page, 'harass').nth(1).getByTestId('ladder.step_duration').fill('96');
    await page.getByTestId('ladder.reason').fill('Longer first restriction');
    await expect(page.getByTestId('ladder.send')).toBeDisabled();
    expect(console.sent(PUT)).toEqual([]);
    expect(await violations(page)).toEqual([]);
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    expect(await violations(page)).toEqual([]);
  });
});

test.describe('the sanction reason codes (A16, P-0794)', () => {
  test('the list: in order; words for known keys, a badge for keys the catalogue lacks; retired', async ({
    page,
  }) => {
    await open(page, '/safety/sanctions?tab=reasons');
    await expect(page.getByTestId('reasons.code')).toHaveText([
      'money_request',
      'harassment',
      'fake_identity',
      'minor',
      'old_rudeness',
    ]);
    await expect(row(page, 'minor').getByTestId('reasons.message')).toContainText(
      'only for people aged 18 and over',
    );
    // `sanction.money_request` has words since P-0951 (placeholder copy, GAP-MOD09-94); the badge
    // for a key the catalogue lacks is the label's on old_rudeness, and the editor's below.
    await expect(row(page, 'money_request').getByTestId('reasons.message')).toContainText(
      'asking members for money',
    );
    await expect(row(page, 'harassment').getByTestId('reasons.label')).toContainText('Harassment');
    await expect(row(page, 'harassment').getByTestId('reasons.message')).toHaveText('None');
    // P-1484: a warning's own text (P-1483) beside the message; none, the general warning line.
    await expect(row(page, 'harassment').getByTestId('reasons.warning')).toContainText(
      'We’ve sent you a warning for harassing other members.',
    );
    await expect(row(page, 'harassment').getByTestId('reasons.warning')).toContainText(
      'sanction.warning.harassment',
    );
    await expect(row(page, 'fake_identity').getByTestId('reasons.warning_unknown')).toContainText(
      'Not in the catalogue',
    );
    await expect(row(page, 'minor').getByTestId('reasons.warning')).toHaveText('None');
    await expect(row(page, 'old_rudeness').getByTestId('reasons.active')).toHaveText('Retired');
    await expect(row(page, 'old_rudeness').getByTestId('reasons.label_unknown')).toBeVisible();
    // The tab lives in the URL.
    await page.getByRole('button', { name: 'Ladder', exact: true }).click();
    await expect(page).toHaveURL(/\/safety\/sanctions$/);
  });

  test('a new code: its checks; the key warnings; its body; a code in use', async ({ page }) => {
    const { console } = await open(page, '/safety/sanctions?tab=reasons');
    await page.getByTestId('reasons.new').click();
    const form = page.getByTestId('reason.form');
    await form.getByTestId('reason.code').fill('Bad');
    await form.getByTestId('reason.label_key').fill('x');
    await form.getByTestId('reason.reason').fill('A new reason');
    await form.getByTestId('reason.send').click();
    await expect(form).toContainText('Use 3 to 40 lower-case letters and _.');
    await expect(form).toContainText('Use 3 to 100 lower-case letters, digits, _ and dots');
    await form.getByTestId('reason.code').fill('fraud_ring');
    await form.getByTestId('reason.permanent').check();
    await expect(form).toContainText('A permanent reason’s code starts with “permanent”.');
    await form.getByTestId('reason.permanent').uncheck();
    await form.getByTestId('reason.label_key').fill('reason.sanction.money_request');
    await expect(form.getByTestId('reason.label_preview')).toHaveText('Reads: “Money request”');
    await form.getByTestId('reason.member_message_key').fill('sanction.fraud_ring');
    await expect(form.getByTestId('reason.message_unknown')).toContainText(
      'Members could see this key instead of words',
    );
    await form.getByTestId('reason.member_warning_key').fill('Bad Key');
    await form.getByTestId('reason.send').click();
    await expect(form).toContainText('Use 3 to 100 lower-case letters, digits, _ and dots');
    await form.getByTestId('reason.member_warning_key').fill('sanction.warning.fraud_ring');
    await expect(form.getByTestId('reason.warning_unknown')).toContainText(
      'Members could see this key instead of words',
    );
    await form.getByTestId('reason.member_warning_key').fill('sanction.warning.money_request');
    await expect(form.getByTestId('reason.warning_unknown')).toHaveCount(0);
    await expect(form.getByTestId('reason.warning_preview')).toContainText(
      'We’ve sent you a warning for asking members for money.',
    );
    await form.getByTestId('reason.category').selectOption('money');
    await form.getByTestId('reason.sort').fill('30');
    expect(console.sent(POST)).toEqual([]);
    // A warning, not a block (Q2): it is sent.
    await form.getByTestId('reason.send').click();
    await expect(page.getByTestId('rbac.sent')).toContainText(`…${REASON_APPROVAL.slice(-4)}`);
    expect(console.sent(POST)).toEqual([
      {
        code: 'fraud_ring',
        category: 'money',
        label_key: 'reason.sanction.money_request',
        member_message_key: 'sanction.fraud_ring',
        member_warning_key: 'sanction.warning.money_request',
        is_permanent: false,
        sort: 30,
        reason: 'A new reason',
      },
    ]);
    await expect(page.getByTestId('reasons.new_panel')).toHaveCount(0);
    await page.getByTestId('reasons.new').click();
    await page.getByTestId('reason.code').fill('harassment');
    await page.getByTestId('reason.label_key').fill('reason.sanction.harassment');
    await page.getByTestId('reason.reason').fill('Again');
    await page.getByTestId('reason.send').click();
    await expect(page.getByTestId('reason.form')).toContainText('This code is already in use.');
  });

  test('a change: only what changed, If-Match as the row’s etag; nothing changed is said', async ({
    page,
  }) => {
    const { console } = await open(page, '/safety/sanctions?tab=reasons');
    await row(page, 'harassment').getByTestId('reasons.edit').click();
    const form = page.getByTestId('reasons.change_panel');
    await expect(form.getByTestId('reason.code_fixed')).toHaveText('harassment');
    await form.getByTestId('reason.reason').fill('Order it first');
    await form.getByTestId('reason.send').click();
    await expect(form.getByTestId('reason.no_change')).toHaveText('Nothing has changed.');
    await form.getByTestId('reason.sort').fill('0');
    await form.getByTestId('reason.member_message_key').fill('sanction.minor');
    await form.getByTestId('reason.send').click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    expect(console.sent(patch('harassment'))).toEqual([
      { member_message_key: 'sanction.minor', sort: 0, reason: 'Order it first' },
    ]);
    expect(ifMatches(console, 'PATCH')).toEqual(['"etag-harassment"']);
  });

  test('P-1484: a change shows the stored warning key and clears it as null', async ({ page }) => {
    const { console } = await open(page, '/safety/sanctions?tab=reasons');
    await row(page, 'harassment').getByTestId('reasons.edit').click();
    const form = page.getByTestId('reasons.change_panel');
    await expect(form.getByTestId('reason.member_warning_key')).toHaveValue(
      'sanction.warning.harassment',
    );
    await expect(form.getByTestId('reason.warning_preview')).toContainText(
      'harassing other members',
    );
    await form.getByTestId('reason.member_warning_key').fill('');
    await expect(form.getByTestId('reason.warning_preview')).toHaveCount(0);
    await form.getByTestId('reason.reason').fill('Use the general line');
    await form.getByTestId('reason.send').click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    expect(console.sent(patch('harassment'))).toEqual([
      { member_warning_key: null, reason: 'Use the general line' },
    ]);
    expect(ifMatches(console, 'PATCH')).toEqual(['"etag-harassment"']);
  });

  test('Q3: retiring the last active reason of a category asks first, naming it', async ({
    page,
  }) => {
    const { console } = await open(page, '/safety/sanctions?tab=reasons');
    await row(page, 'fake_identity').getByTestId('reasons.edit').click();
    const form = page.getByTestId('reasons.change_panel');
    await form.getByTestId('reason.active').uncheck();
    await form.getByTestId('reason.reason').fill('No longer used');
    await form.getByTestId('reason.send').click();
    await expect(form.getByTestId('reason.confirm_last')).toContainText(
      'This is the last active reason for Fake profile',
    );
    await form.getByTestId('reason.keep_active').click();
    await expect(form.getByTestId('reason.confirm_last')).toHaveCount(0);
    expect(console.sent(patch('fake_identity'))).toEqual([]);
    await form.getByTestId('reason.send').click();
    await form.getByTestId('reason.confirm_retire').click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    expect(console.sent(patch('fake_identity'))).toEqual([
      { is_active: false, reason: 'No longer used' },
    ]);
  });

  test('a code a macro still uses is refused with the API’s problem; 412 offers the latest', async ({
    page,
  }) => {
    const { state, changeElsewhere } = await open(page, '/safety/sanctions?tab=reasons');
    state.macroUsesIt = true;
    await row(page, 'money_request').getByTestId('reasons.edit').click();
    const form = page.getByTestId('reasons.change_panel');
    await form.getByTestId('reason.sort').fill('5');
    await form.getByTestId('reason.reason').fill('Move it down');
    await form.getByTestId('reason.send').click();
    await expect(form.getByTestId('reason.refused')).toBeVisible();
    changeElsewhere();
    state.macroUsesIt = false;
    await form.getByTestId('reason.send').click();
    await expect(form.getByTestId('reason.stale')).toBeVisible();
  });

  test('P-1021: C1 a change refused as illegal_state says an active macro still uses the code', async ({
    page,
  }) => {
    const { state } = await open(page, '/safety/sanctions?tab=reasons');
    state.macroUsesIt = true;
    await row(page, 'money_request').getByTestId('reasons.edit').click();
    const form = page.getByTestId('reasons.change_panel');
    await form.getByTestId('reason.sort').fill('5');
    await form.getByTestId('reason.reason').fill('Move it down');
    await form.getByTestId('reason.send').click();
    await expect(form.getByTestId('reason.refused')).toHaveText(
      'An active safety macro still uses this reason code. Change or turn off that macro first, then try again.',
    );
  });

  test('P-1204: a code with a change waiting says so and links to it instead of Edit', async ({
    page,
  }) => {
    await open(page, '/safety/sanctions?tab=reasons', {}, { pending: { reasons: ['harassment'] } });
    const waiting = row(page, 'harassment');
    await expect(waiting.getByTestId('reasons.waiting')).toHaveText('Change waiting for approval');
    await expect(waiting.getByTestId('reasons.edit')).toHaveCount(0);
    await expect(waiting.getByTestId('rbac.view-request')).toHaveAttribute(
      'href',
      `/access/approvals/${REASON_APPROVAL}`,
    );
    const free = row(page, 'money_request');
    await expect(free.getByTestId('reasons.waiting')).toHaveCount(0);
    await expect(free.getByTestId('reasons.edit')).toBeVisible();
    expect(await violations(page)).toEqual([]);
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    expect(await violations(page)).toEqual([]);
  });

  test('without sanctions.manage the page is not offered', async ({ page }) => {
    await open(page, '/safety/cases', { permissions: ['cases.read'] });
    await expect(page.getByRole('link', { name: 'Sanctions' })).toHaveCount(0);
  });
});
