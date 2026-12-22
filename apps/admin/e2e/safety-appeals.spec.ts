import { expect, test, type Page } from '@playwright/test';
import { answerApprovals } from './support/approvals';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { answerRbac } from './support/rbac';
import {
  APPEAL_CASE,
  BAN_APPEAL,
  DECIDED_APPEAL,
  GONE_APPEAL,
  MINE_APPEAL,
  UNBAN_APPROVAL,
  WAITING_APPEAL,
  answerSafetyAppeals,
} from './support/safety-appeals';
import { mockSystem } from './support/shell';

// Admin spec A16 `/safety/appeals` (MOD-09-ADM-03, P-0793; MOD-09 plan rules 23–25; TRX-568;
// coordinator, 22 Dec 2026): the queue, an appeal, claim, uphold and overturn (a ban for
// approval), rule 24's original decider, and the screenshots through the shared evidence viewer.

const REVIEWER = ['appeals.decide', 'cases.read', 'conversations.read_reported'];

const open = async (
  page: Page,
  path = '/safety/appeals',
  initial: Partial<Omit<FakeState, 'calls'>> = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: REVIEWER, ...initial });
  answerRbac(console);
  answerApprovals(console);
  const fake = answerSafetyAppeals(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return { console, ...fake };
};

const refs = (page: Page) => page.getByTestId('appeals.table').getByTestId('appeals.ref');
const decideOp = (id: string) => `POST /admin/v1/appeals/${id}/decide`;
const claimOp = (id: string) => `POST /admin/v1/appeals/${id}/claim`;

test.describe('appeals (A16, P-0793)', () => {
  test('the queue: oldest due first; what it is about; status words; overdue; the nav item', async ({
    page,
  }) => {
    await open(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Appeals');
    await expect(refs(page)).toHaveText(['A-302', 'A-301', 'A-303', 'A-304']);
    const ban = page.getByRole('row').filter({ hasText: 'A-302' });
    await expect(ban.getByTestId('appeals.sanction')).toContainText('Ban');
    await expect(ban.getByTestId('appeals.status')).toHaveText('In review');
    await expect(ban.getByTestId('queue.overdue')).toHaveText('Overdue');
    await expect(
      page.getByRole('row').filter({ hasText: 'A-304' }).getByTestId('appeals.sanction'),
    ).toContainText('Warning');
    await expect(page.getByRole('link', { name: 'Appeals' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  test('filters and the sort live in the URL', async ({ page }) => {
    await open(page);
    await page.getByTestId('appeals.status_filter').selectOption('submitted');
    await expect(page).toHaveURL(/status=submitted/);
    await expect(refs(page)).toHaveText(['A-301', 'A-303']);
    await page.getByTestId('appeals.status_filter').selectOption('');
    await page.getByTestId('appeals.sanction_kind_filter').selectOption('warning');
    await expect(refs(page)).toHaveText(['A-304']);
    await page.getByTestId('appeals.sanction_kind_filter').selectOption('');
    await page.getByTestId('appeals.sort').selectOption('created_at:desc');
    await expect(refs(page)).toHaveText(['A-303', 'A-301', 'A-302', 'A-304']);
  });

  test('an appeal: the original decision, the text, the history and the case', async ({ page }) => {
    await open(page, `/safety/appeals/${WAITING_APPEAL}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('A-301');
    await expect(page.getByTestId('appeal.original')).toContainText('Ngozi Eze');
    await expect(page.getByTestId('appeal.sanction')).toContainText('Restriction from');
    await expect(page.getByTestId('appeal.text')).toContainText('Please look at the whole chat.');
    await expect(page.getByTestId('appeal.history_item')).toHaveCount(1);
    await expect(page.getByTestId('appeal.case_link')).toHaveAttribute(
      'href',
      `/safety/cases/${APPEAL_CASE}`,
    );
  });

  test('claim: a reason and a key; then the decision is offered', async ({ page }) => {
    const { console } = await open(page, `/safety/appeals/${WAITING_APPEAL}`);
    await page.getByTestId('appeal.claim_save').click();
    await expect(page.getByTestId('appeal.claim')).toContainText('Write a reason of 5');
    expect(console.sent(claimOp(WAITING_APPEAL))).toEqual([]);
    await page.getByTestId('appeal.claim_reason').fill('Taking this one');
    await page.getByTestId('appeal.claim_save').click();
    await expect(page.getByText('Appeal claimed.')).toBeVisible();
    expect(console.sent(claimOp(WAITING_APPEAL))).toEqual([{ reason: 'Taking this one' }]);
    expect(console.keys(claimOp(WAITING_APPEAL))[0]).toMatch(/.+/);
    await expect(page.getByTestId('appeal.decide')).toBeVisible();
  });

  test('another reviewer’s claim is said', async ({ page }) => {
    const { state } = await open(page, `/safety/appeals/${WAITING_APPEAL}`);
    state.claimedElsewhere = true;
    await page.getByTestId('appeal.claim_reason').fill('Taking this one');
    await page.getByTestId('appeal.claim_save').click();
    await expect(page.getByTestId('appeal.refused')).toHaveText(
      'Another reviewer has this appeal.',
    );
  });

  test('uphold: the note, the fixed message key and the reason; then decided', async ({ page }) => {
    const { console } = await open(page, `/safety/appeals/${WAITING_APPEAL}`);
    await page.getByTestId('appeal.claim_reason').fill('Taking this one');
    await page.getByTestId('appeal.claim_save').click();
    await page.getByTestId('appeal.decide_save').click();
    await expect(page.getByTestId('appeal.decide')).toContainText('Choose uphold or overturn.');
    expect(console.sent(decideOp(WAITING_APPEAL))).toEqual([]);
    await page.getByTestId('appeal.decision_uphold').check();
    await expect(page.getByTestId('appeal.member_message')).toContainText('appeal.upheld');
    await page.getByTestId('appeal.note').fill('The messages crossed the line.');
    await page.getByTestId('appeal.decide_reason').fill('Read the whole chat');
    await page.getByTestId('appeal.decide_save').click();
    await expect(page.getByText('Appeal upheld.')).toBeVisible();
    expect(console.sent(decideOp(WAITING_APPEAL))).toEqual([
      {
        decision: 'uphold',
        member_message_key: 'appeal.upheld',
        decision_note: 'The messages crossed the line.',
        reason: 'Read the whole chat',
      },
    ]);
    await expect(page.getByTestId('appeal.decided')).toContainText('Upheld');
  });

  test('overturning a ban is sent for approval (202), with the request', async ({ page }) => {
    const { console } = await open(page, `/safety/appeals/${BAN_APPEAL}`);
    await page.getByTestId('appeal.decision_overturn').check();
    await expect(page.getByTestId('appeal.overturn_effect')).toContainText(
      'needs a second admin’s approval',
    );
    await expect(page.getByTestId('appeal.member_message')).toContainText('appeal.overturned');
    await page.getByTestId('appeal.note').fill('Wrong account was banned.');
    await page.getByTestId('appeal.decide_reason').fill('Mistaken identity');
    await page.getByTestId('appeal.decide_save').click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    await expect(page.getByTestId('rbac.sent').getByRole('link')).toHaveAttribute(
      'href',
      `/access/approvals/${UNBAN_APPROVAL}`,
    );
    expect(console.sent(decideOp(BAN_APPEAL))).toEqual([
      {
        decision: 'overturn',
        member_message_key: 'appeal.overturned',
        decision_note: 'Wrong account was banned.',
        reason: 'Mistaken identity',
      },
    ]);
  });

  test('rule 24: the original decider neither claims nor decides', async ({ page }) => {
    await open(page, `/safety/appeals/${MINE_APPEAL}`);
    await expect(page.getByTestId('appeal.why_not')).toContainText(
      'You made the original decision',
    );
    await expect(page.getByTestId('appeal.claim')).toHaveCount(0);
    await expect(page.getByTestId('appeal.decide')).toHaveCount(0);
  });

  test('a decided appeal, and one out of reach', async ({ page }) => {
    await open(page, `/safety/appeals/${DECIDED_APPEAL}`);
    await expect(page.getByTestId('appeal.decided')).toContainText('Decided by Ngozi Eze');
    await expect(page.getByTestId('appeal.decision_note')).toHaveText('The messages were spam.');
    await page.goto(`/safety/appeals/${GONE_APPEAL}`);
    await expect(page.getByTestId('appeal.not_found')).toBeVisible();
  });

  test('the screenshots: a reason, no key, the caption, the watermark; none without the permission', async ({
    page,
  }) => {
    const { console } = await open(page, `/safety/appeals/${WAITING_APPEAL}`);
    await page.getByTestId('evidence.open').click();
    await page
      .getByRole('textbox', { name: /Why you need to see it/ })
      .fill('Checking the screenshots');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Open evidence' }).click();
    await expect(page.getByTestId('evidence.viewer')).toBeVisible();
    await expect(page.getByTestId('evidence.caption')).toHaveText('The question they asked me');
    await expect(page.getByTestId('evidence.watermark')).toContainText('Ada Admin');
    const op = `POST /admin/v1/appeals/${WAITING_APPEAL}/evidence`;
    expect(console.sent(op)).toEqual([{ reason: 'Checking the screenshots' }]);
    expect(console.keys(op)).toEqual([null]);
  });

  test('without conversations.read_reported, no screenshots', async ({ page }) => {
    await open(page, `/safety/appeals/${WAITING_APPEAL}`, {
      permissions: ['appeals.decide'],
    });
    await expect(page.getByTestId('evidence.no_permission')).toBeVisible();
    await expect(page.getByTestId('appeal.case_link')).toHaveCount(0);
  });
});
