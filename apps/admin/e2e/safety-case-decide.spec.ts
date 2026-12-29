import { expect, test, type Page } from '@playwright/test';
import { answerApprovals } from './support/approvals';
import { violations } from './support/axe';
import { fakeConsoleApi, problem, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { answerRbac } from './support/rbac';
import {
  CHARGEBACK_CASE,
  CHARGEBACK_WON_CASE,
  DECIDED_CASE,
  MACRO_BROKEN,
  MACRO_FIRST,
  MACRO_MINOR,
  MINE_CASE,
  OTHERS_CASE,
  REPORT_CASE,
  answerSafetyCases,
} from './support/safety-cases';
import { mockSystem } from './support/shell';

// Admin spec A14 `/safety/cases/:id` decisions (MOD-09-ADM-01b, P-0789; rules 15, 18, 20, 26):
// the decide panel on my own claim, the reasons each decision allows (P-0807), the reviewer's own
// reason (never prefilled), a decision off the ladder, a ban for approval, the refusals; the
// case record: sanction history, watchers, flags.

const REVIEWER = ['cases.read', 'cases.claim', 'users.read'];
const DECIDE = `POST /admin/v1/cases/${MINE_CASE}/decide`;

const open = async (
  page: Page,
  id = MINE_CASE,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  cases: { chargebackCases?: boolean; chargebackReason?: boolean; ladder?: boolean } = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: REVIEWER, ...initial });
  answerRbac(console);
  answerApprovals(console);
  const fake = answerSafetyCases(console, cases);
  await page.goto(`/safety/cases/${id}`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return { console, ...fake };
};

const options = (page: Page, testId: string) =>
  page
    .getByTestId(testId)
    .locator('option')
    .evaluateAll((items) => items.map((item) => (item as HTMLOptionElement).value).filter(Boolean));

const adminReason = (page: Page) => page.getByRole('textbox', { name: /Your reason/ });
const dialog = (page: Page) => page.getByRole('alertdialog');

test.describe('deciding a case (A14, P-0789)', () => {
  test('my claim: the panel offers only what a reason allows; the record shows history, watchers and the QA flag', async ({
    page,
  }) => {
    await open(page);
    await expect(page.getByTestId('case_decide.panel')).toBeVisible();
    expect(await options(page, 'case_decide.decision')).toEqual([
      'dismiss',
      'warn',
      'restrict',
      'suspend',
      'ban',
      'escalate',
    ]);
    await expect(page.getByTestId('case_decide.reason_code')).toBeDisabled();
    await page.getByTestId('case_decide.decision').selectOption('restrict');
    expect(await options(page, 'case_decide.reason_code')).toEqual(['harassment']);
    await page.getByTestId('case_decide.decision').selectOption('ban');
    expect(await options(page, 'case_decide.reason_code')).toEqual([
      'harassment',
      'minor',
      'quiet_note',
    ]);
    await expect(page.getByTestId('case_record.history_item')).toHaveCount(1);
    await expect(page.getByTestId('case_record.history_item')).toContainText('Warning');
    await expect(page.getByTestId('case_record.history_item')).toContainText('Tobi');
    await expect(page.getByTestId('case_record.watcher_names')).toHaveText('Tobi');
    await expect(page.getByTestId('case_record.sampled')).toHaveText('Sampled for QA');
  });

  test('a warning: the reason’s message goes with it, and the reviewer types their own reason', async ({
    page,
  }) => {
    const { console } = await open(page);
    await page.getByTestId('case_decide.decision').selectOption('warn');
    await page.getByTestId('case_decide.reason_code').selectOption('quiet_note');
    // A reason with no member message cannot act on the member.
    await page.getByTestId('case_decide.open').click();
    await expect(page.getByTestId('case_decide.panel')).toContainText(
      'This reason has no message for the member',
    );
    await expect(dialog(page)).toHaveCount(0);
    await page.getByTestId('case_decide.reason_code').selectOption('harassment');
    await expect(page.getByTestId('case_decide.member_message')).toContainText(
      'sanction.message.harassment',
    );
    await page.getByTestId('case_decide.note').fill('Second report this month');
    await page.getByTestId('case_decide.open').click();
    // Never prefilled.
    await expect(adminReason(page)).toHaveValue('');
    await adminReason(page).fill('Abusive messages, confirmed in the transcript');
    await dialog(page).getByRole('button', { name: 'Warn' }).click();
    await expect(page.getByText('Case decided.')).toBeVisible();
    await expect(page).toHaveURL(/\/safety\/cases$/);
    expect(console.sent(DECIDE)).toEqual([
      {
        decision: 'warn',
        reason_code: 'harassment',
        member_message_key: 'sanction.message.harassment',
        note: 'Second report this month',
        reason: 'Abusive messages, confirmed in the transcript',
      },
    ]);
    expect(console.keys(DECIDE)[0]).toBeTruthy();
  });

  test('off the ladder: the dialog stays, asks why, keeps the typed reason, and sends again', async ({
    page,
  }) => {
    const { console } = await open(page);
    await page.getByTestId('case_decide.decision').selectOption('suspend');
    await page.getByTestId('case_decide.reason_code').selectOption('harassment');
    await page.getByTestId('case_decide.duration').fill('24');
    // P-1200: with no ladder read, the panel says so and decide asks instead.
    await expect(page.getByTestId('case_decide.ladder_failed')).toBeVisible();
    await page.getByTestId('case_decide.open').click();
    await adminReason(page).fill('Threats in two chats');
    await dialog(page).getByRole('button', { name: 'Suspend' }).click();
    await expect(page.getByTestId('case_decide.off_ladder_block')).toBeVisible();
    await expect(adminReason(page)).toHaveValue('Threats in two chats');
    // Without the why, nothing more is sent.
    await dialog(page).getByRole('button', { name: 'Suspend' }).click();
    await expect(dialog(page)).toContainText('Write why you are leaving the ladder');
    expect(console.sent(DECIDE)).toHaveLength(1);
    await page
      .getByTestId('case_decide.off_ladder')
      .fill('A shorter suspension fits a first threat');
    await dialog(page).getByRole('button', { name: 'Suspend' }).click();
    await expect(page.getByText('Case decided.')).toBeVisible();
    const sent = console.sent(DECIDE);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({
      decision: 'suspend',
      reason_code: 'harassment',
      member_message_key: 'sanction.message.harassment',
      duration_hours: 24,
      off_ladder_reason: 'A shorter suspension fits a first threat',
      reason: 'Threats in two chats',
    });
    const keys = console.keys(DECIDE);
    expect(keys[0]).not.toEqual(keys[1]);
  });

  test('P-1200: the ladder’s suggestion is shown; deciding on it asks nothing more and sends the version', async ({
    page,
  }) => {
    const { console } = await open(page, MINE_CASE, {}, { ladder: true });
    await page.getByTestId('case_decide.decision').selectOption('suspend');
    await page.getByTestId('case_decide.reason_code').selectOption('harassment');
    const ladder = page.getByTestId('case_decide.ladder');
    await expect(ladder).toContainText(
      'The sanctions ladder suggests: Suspend for 72 h. Earlier sanctions in this category: 1.',
    );
    // No length is open-ended, not the suggestion's 72 hours.
    await expect(page.getByTestId('case_decide.ladder_leaves')).toBeVisible();
    await page.getByTestId('case_decide.duration').fill('72');
    await expect(page.getByTestId('case_decide.ladder_leaves')).toHaveCount(0);
    await page.getByTestId('case_decide.open').click();
    await expect(page.getByTestId('case_decide.off_ladder_block')).toHaveCount(0);
    await adminReason(page).fill('Threats in two chats');
    await dialog(page).getByRole('button', { name: 'Suspend' }).click();
    await expect(page.getByText('Case decided.')).toBeVisible();
    expect(console.sent(DECIDE)).toEqual([
      {
        decision: 'suspend',
        reason_code: 'harassment',
        member_message_key: 'sanction.message.harassment',
        duration_hours: 72,
        ladder_version: 3,
        reason: 'Threats in two chats',
      },
    ]);
  });

  test('P-1200: off the ladder’s suggestion, the confirmation asks why before anything is sent', async ({
    page,
  }) => {
    const { console } = await open(page, MINE_CASE, {}, { ladder: true });
    await page.getByTestId('case_decide.decision').selectOption('suspend');
    await page.getByTestId('case_decide.reason_code').selectOption('harassment');
    await page.getByTestId('case_decide.duration').fill('24');
    await expect(page.getByTestId('case_decide.ladder_leaves')).toBeVisible();
    await page.getByTestId('case_decide.open').click();
    await expect(page.getByTestId('case_decide.off_ladder_block')).toContainText(
      'The ladder suggests Suspend for 72 h for this member and reason.',
    );
    await adminReason(page).fill('Threats in two chats');
    await dialog(page).getByRole('button', { name: 'Suspend' }).click();
    await expect(dialog(page)).toContainText('Write why you are leaving the ladder');
    expect(console.sent(DECIDE)).toEqual([]);
    await page
      .getByTestId('case_decide.off_ladder')
      .fill('A shorter suspension fits a first threat');
    await dialog(page).getByRole('button', { name: 'Suspend' }).click();
    await expect(page.getByText('Case decided.')).toBeVisible();
    expect(console.sent(DECIDE)).toEqual([
      {
        decision: 'suspend',
        reason_code: 'harassment',
        member_message_key: 'sanction.message.harassment',
        duration_hours: 24,
        off_ladder_reason: 'A shorter suspension fits a first threat',
        ladder_version: 3,
        reason: 'Threats in two chats',
      },
    ]);
  });

  test('P-1200: a dismissal and a reason with no steps show no suggestion', async ({ page }) => {
    await open(page, MINE_CASE, {}, { ladder: true });
    await page.getByTestId('case_decide.decision').selectOption('dismiss');
    await page.getByTestId('case_decide.reason_code').selectOption('harassment');
    await expect(page.getByTestId('case_decide.ladder')).toHaveCount(0);
    await page.getByTestId('case_decide.decision').selectOption('warn');
    await page.getByTestId('case_decide.reason_code').selectOption('quiet_note');
    await expect(page.getByTestId('case_decide.ladder')).toHaveCount(0);
    await expect(page.getByTestId('case_decide.ladder_failed')).toHaveCount(0);
  });

  for (const theme of ['light', 'dark'] as const) {
    test(`P-1200: the suggestion and the question in the confirmation have no axe violations in ${theme}`, async ({
      page,
    }) => {
      await page.addInitScript((value) => localStorage.setItem('mm-theme', value), theme);
      await open(page, MINE_CASE, {}, { ladder: true });
      await page.getByTestId('case_decide.decision').selectOption('suspend');
      await page.getByTestId('case_decide.reason_code').selectOption('harassment');
      await expect(page.getByTestId('case_decide.ladder_leaves')).toBeVisible();
      expect(await violations(page)).toEqual([]);
      await page.getByTestId('case_decide.open').click();
      await expect(page.getByTestId('case_decide.off_ladder_block')).toBeVisible();
      expect(await violations(page)).toEqual([]);
    });
  }

  test('a restriction: the length and the ticked scopes, in the contract’s order', async ({
    page,
  }) => {
    const { console } = await open(page);
    await page.getByTestId('case_decide.decision').selectOption('restrict');
    await page.getByTestId('case_decide.reason_code').selectOption('harassment');
    await page.getByTestId('case_decide.duration').fill('0');
    await page.getByTestId('case_decide.open').click();
    await expect(page.getByTestId('case_decide.panel')).toContainText('Enter whole hours');
    await page.getByTestId('case_decide.duration').fill('');
    await page.getByTestId('case_decide.scope-group_posts').check();
    await page.getByTestId('case_decide.scope-new_conversations').check();
    await page.getByTestId('case_decide.open').click();
    // P-0872: no length set, so the confirmation says plainly there is no end date.
    await expect(dialog(page).getByTestId('case_decide.open_ended')).toContainText('No end date');
    await adminReason(page).fill('Spam in groups and new chats');
    await dialog(page).getByRole('button', { name: 'Restrict' }).click();
    await expect(page.getByText('Case decided.')).toBeVisible();
    expect(console.sent(DECIDE)).toEqual([
      {
        decision: 'restrict',
        reason_code: 'harassment',
        member_message_key: 'sanction.message.harassment',
        scope: ['new_conversations', 'group_posts'],
        reason: 'Spam in groups and new chats',
      },
    ]);
  });

  test('P-1021: X8 (h) a refused length, scope and reason code are said on the panel, the form kept', async ({
    page,
  }) => {
    const { console } = await open(page);
    console.answer(DECIDE, () =>
      problem(422, 'validation', {
        errors: [
          { path: 'duration_hours', code: 'out_of_range', message: 'English' },
          { path: 'scope', code: 'not_allowed', message: 'English' },
          { path: 'reason_code', code: 'not_allowed', message: 'English' },
        ],
      }),
    );
    await page.getByTestId('case_decide.decision').selectOption('restrict');
    await page.getByTestId('case_decide.reason_code').selectOption('harassment');
    await page.getByTestId('case_decide.duration').fill('24');
    await page.getByTestId('case_decide.scope-group_posts').check();
    await page.getByTestId('case_decide.open').click();
    await adminReason(page).fill('Spam in groups');
    await dialog(page).getByRole('button', { name: 'Restrict' }).click();
    // The fields are on the page: the dialog closes onto them.
    await expect(dialog(page)).toHaveCount(0);
    await expect(page.getByTestId('case_decide.duration')).toHaveAccessibleDescription(
      /Check Length in hours: it isn.t in the right format\./,
    );
    await expect(page.getByTestId('case_decide.scope_error')).toHaveText(
      /That choice for What the member cannot do isn.t available\. Pick another\./,
    );
    await expect(page.getByTestId('case_decide.reason_code')).toHaveAccessibleDescription(
      /That choice for Reason code isn.t available\. Pick another\./,
    );
    await expect(page.getByTestId('case_decide.duration')).toHaveValue('24');
    await expect(page.getByTestId('case_decide.reason_code')).toHaveValue('harassment');
    await expect(page.getByTestId('case_decide.scope-group_posts')).toBeChecked();
    expect(console.sent(DECIDE)).toHaveLength(1);
  });

  test('P-1021: X8 (h) a refused reviewer reason keeps the dialog open with what was typed', async ({
    page,
  }) => {
    const { console } = await open(page);
    console.answer(DECIDE, () =>
      problem(422, 'validation', {
        errors: [{ path: 'reason', code: 'contact_details', message: 'English' }],
      }),
    );
    await page.getByTestId('case_decide.decision').selectOption('restrict');
    await page.getByTestId('case_decide.reason_code').selectOption('harassment');
    await page.getByTestId('case_decide.scope-group_posts').check();
    await page.getByTestId('case_decide.open').click();
    await adminReason(page).fill('Call me on 0803 555 0100');
    await dialog(page).getByRole('button', { name: 'Restrict' }).click();
    await expect(dialog(page).getByTestId('case_decide.reason_refused')).toHaveText(
      'Remove contact details from Your reason.',
    );
    await expect(adminReason(page)).toHaveValue('Call me on 0803 555 0100');
    expect(console.sent(DECIDE)).toHaveLength(1);
  });

  test('a ban goes to a second admin: 202, the case stays claimed and says it is waiting', async ({
    page,
  }) => {
    const { console } = await open(page);
    await page.getByTestId('case_decide.decision').selectOption('ban');
    await page.getByTestId('case_decide.reason_code').selectOption('minor');
    await page.getByTestId('case_decide.open').click();
    await expect(dialog(page)).toContainText('A second admin approves it');
    await adminReason(page).fill('Under-18 confirmed by the age check');
    await dialog(page).getByRole('button', { name: 'Send for approval' }).click();
    await expect(page.getByText('Ban sent for approval.', { exact: false })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(MINE_CASE));
    await expect(page.getByTestId('cases.awaiting_approval')).toBeVisible();
    await expect(page.getByTestId('case_decide.why_not')).toHaveText(
      'A decision on this case is waiting for a second admin.',
    );
    expect(console.sent(DECIDE)).toEqual([
      {
        decision: 'ban',
        reason_code: 'minor',
        member_message_key: 'sanction.message.minor',
        reason: 'Under-18 confirmed by the age check',
      },
    ]);
  });

  test('refusals: an unavailable action keeps the form; another admin’s claim closes it and refreshes', async ({
    page,
  }) => {
    const { console, state, claimElsewhere } = await open(page);
    state.decideMode = 'unavailable';
    await page.getByTestId('case_decide.decision').selectOption('dismiss');
    await page.getByTestId('case_decide.reason_code').selectOption('harassment');
    await page.getByTestId('case_decide.open').click();
    await adminReason(page).fill('Not against the rules');
    await dialog(page).getByRole('button', { name: 'Dismiss' }).click();
    await expect(
      page.getByText('This action is not available right now.', { exact: false }),
    ).toBeVisible();
    await expect(dialog(page)).toBeVisible();
    await expect(adminReason(page)).toHaveValue('Not against the rules');
    state.decideMode = 'ok';
    await console.settled();
    claimElsewhere(MINE_CASE);
    await dialog(page).getByRole('button', { name: 'Dismiss' }).click();
    await expect(page.getByText('The list has been refreshed.', { exact: false })).toBeVisible();
    await expect(dialog(page)).toHaveCount(0);
    await expect(page.getByTestId('case_decide.why_not')).toHaveText(
      'Another reviewer has claimed this case.',
    );
    expect(console.sent(DECIDE)).toHaveLength(2);
  });

  test('a macro fills the form with its note filled in; the reviewer still writes their own reason (P-0790)', async ({
    page,
  }) => {
    const { console } = await open(page);
    // The one whose reason no longer allows its decision is listed, off.
    await expect(
      page.locator(`[data-testid="case_decide.macro"] option[value="${MACRO_BROKEN}"]`),
    ).toBeDisabled();
    await expect(page.getByTestId('case_decide.macros_off')).toContainText('Old minor restriction');
    await page.getByTestId('case_decide.macro').selectOption(MACRO_FIRST);
    await expect(page.getByTestId('case_decide.decision')).toHaveValue('suspend');
    await expect(page.getByTestId('case_decide.reason_code')).toHaveValue('harassment');
    await expect(page.getByTestId('case_decide.duration')).toHaveValue('72');
    await expect(page.getByTestId('case_decide.note')).toHaveValue('Reported as R-1045 about Ada');
    await page.getByTestId('case_decide.open').click();
    await expect(adminReason(page)).toHaveValue('');
    await adminReason(page).fill('Checked the transcript myself');
    await dialog(page).getByRole('button', { name: 'Suspend' }).click();
    await expect(page.getByText('Case decided.')).toBeVisible();
    expect(console.sent(DECIDE)).toEqual([
      {
        decision: 'suspend',
        reason_code: 'harassment',
        member_message_key: 'sanction.message.harassment',
        note: 'Reported as R-1045 about Ada',
        macro_id: MACRO_FIRST,
        duration_hours: 72,
        reason: 'Checked the transcript myself',
      },
    ]);
  });

  test('a macro’s own message is sent; another decision drops the macro (P-0790)', async ({
    page,
  }) => {
    const { console } = await open(page);
    await page.getByTestId('case_decide.macro').selectOption(MACRO_MINOR);
    await expect(page.getByTestId('case_decide.member_message')).toContainText(
      'sanction.message.minor_custom',
    );
    await page.getByTestId('case_decide.decision').selectOption('dismiss');
    await expect(page.getByTestId('case_decide.macro')).toHaveValue('');
    await page.getByTestId('case_decide.open').click();
    await adminReason(page).fill('Not against the rules');
    await dialog(page).getByRole('button', { name: 'Dismiss' }).click();
    await expect(page.getByText('Case decided.')).toBeVisible();
    expect(console.sent(DECIDE)).toEqual([
      { decision: 'dismiss', reason_code: 'minor', reason: 'Not against the rules' },
    ]);
  });

  test('no panel unless it is my claim: unclaimed, another’s, decided, or without cases.claim', async ({
    page,
  }) => {
    await open(page, REPORT_CASE);
    await expect(page.getByTestId('case_decide.panel')).toHaveCount(0);
    await expect(page.getByTestId('case_decide.why_not')).toHaveText(
      'Claim this case to decide it.',
    );
    await page.goto(`/safety/cases/${OTHERS_CASE}`);
    await expect(page.getByTestId('case_decide.why_not')).toHaveText(
      'Another reviewer has claimed this case.',
    );
    await page.goto(`/safety/cases/${DECIDED_CASE}`);
    await expect(page.getByTestId('case_decide.why_not')).toHaveText('This case is decided.');
  });

  test('a reader without cases.claim reads the record but cannot decide', async ({ page }) => {
    const { console } = await open(page, MINE_CASE, { permissions: ['cases.read'] });
    await expect(page.getByTestId('case_decide.why_not')).toHaveText(
      'You can read this case but not decide it.',
    );
    await expect(page.getByTestId('case_record.history_item')).toHaveCount(1);
    expect(console.sent('GET /admin/v1/cases/reasons')).toEqual([]);
  });

  test('watch and stop watching, each with its own key', async ({ page }) => {
    const { console } = await open(page);
    await page.getByTestId('case_record.watch').click();
    await expect(page.getByTestId('case_record.watch')).toHaveText('Stop watching');
    await expect(page.getByTestId('case_record.watcher_names')).toHaveText('Tobi, Ada Admin');
    await page.getByTestId('case_record.watch').click();
    await expect(page.getByTestId('case_record.watch')).toHaveText('Watch');
    const put = console.keys(`PUT /admin/v1/cases/${MINE_CASE}/watch`);
    const del = console.keys(`DELETE /admin/v1/cases/${MINE_CASE}/watch`);
    expect(put).toHaveLength(1);
    expect(del).toHaveLength(1);
    expect(put[0]).toBeTruthy();
    expect(put[0]).not.toEqual(del[0]);
  });
});

// P-0872 (MOD-10 rule 23; coordinator rulings of 23 Dec 2026): a chargeback review case shows its
// lost dispute (never card data) and the suggestion, which a moderator confirms or dismisses.
test.describe('a chargeback review case (A14, P-0872)', () => {
  const DECIDE_CB = `POST /admin/v1/cases/${CHARGEBACK_CASE}/decide`;

  test('the dispute and the suggestion; "Use the suggestion" fills the decision and reason only', async ({
    page,
  }) => {
    const { console } = await open(
      page,
      CHARGEBACK_CASE,
      {},
      { chargebackCases: true, chargebackReason: true },
    );
    const block = page.getByTestId('case.chargeback');
    await expect(block.getByTestId('case.chargeback.dispute')).toHaveText('FLW-CB-101');
    await expect(block.getByTestId('case.chargeback.amount')).toHaveText('$9.75');
    await expect(block.getByTestId('case.chargeback.status')).toHaveText('Lost');
    await expect(block).not.toContainText(/card|last4|4081/i);
    await expect(page.getByTestId('case.suggestion.text')).toHaveText(
      'Restrict the member, reason chargeback.',
    );
    await expect(page.getByTestId('case.suggestion.stale')).toHaveCount(0);

    await page.getByTestId('case_decide.use_suggestion').click();
    await expect(page.getByTestId('case_decide.decision')).toHaveValue('restrict');
    await expect(page.getByTestId('case_decide.reason_code')).toHaveValue('chargeback');
    // Never the length, the scope or the note.
    await expect(page.getByTestId('case_decide.duration')).toHaveValue('');
    await expect(page.getByTestId('case_decide.note')).toHaveValue('');
    await page.getByTestId('case_decide.duration').fill('720');
    await page.getByTestId('case_decide.open').click();
    await expect(dialog(page).getByTestId('case_decide.open_ended')).toHaveCount(0);
    await expect(adminReason(page)).toHaveValue('');
    await adminReason(page).fill('Lost chargeback, confirmed with the payment');
    await dialog(page).getByRole('button', { name: 'Restrict' }).click();
    await expect(page.getByText('Case decided.')).toBeVisible();
    expect(console.sent(DECIDE_CB)).toEqual([
      expect.objectContaining({
        decision: 'restrict',
        reason_code: 'chargeback',
        duration_hours: 720,
        reason: 'Lost chargeback, confirmed with the payment',
      }),
    ]);
  });

  test('no button when this reviewer’s reasons do not offer chargeback for a restriction', async ({
    page,
  }) => {
    await open(page, CHARGEBACK_CASE, {}, { chargebackCases: true });
    await expect(page.getByTestId('case.suggestion')).toBeVisible();
    await expect(page.getByTestId('case_decide.panel')).toBeVisible();
    await expect(page.getByTestId('case_decide.use_suggestion')).toHaveCount(0);
  });

  test('a dispute no longer lost: the suggestion says it no longer applies, and no button', async ({
    page,
  }) => {
    await open(page, CHARGEBACK_WON_CASE, {}, { chargebackCases: true, chargebackReason: true });
    await expect(page.getByTestId('case.chargeback.status')).toHaveText('Won');
    await expect(page.getByTestId('case.suggestion.stale')).toContainText(
      'This suggestion no longer applies',
    );
    await expect(page.getByTestId('case_decide.use_suggestion')).toHaveCount(0);
  });

  test('a report case shows neither the dispute nor a suggestion', async ({ page }) => {
    await open(page, MINE_CASE, {}, { chargebackCases: true, chargebackReason: true });
    await expect(page.getByTestId('case_decide.panel')).toBeVisible();
    await expect(page.getByTestId('case.chargeback')).toHaveCount(0);
    await expect(page.getByTestId('case_decide.use_suggestion')).toHaveCount(0);
  });
});
