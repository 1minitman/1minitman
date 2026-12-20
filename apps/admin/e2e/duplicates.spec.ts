import { expect, test, type Page } from '@playwright/test';
import { answerApprovals } from './support/approvals';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import {
  M360,
  OTHER,
  answerDuplicates,
  answerMember360,
  answerMemberActions,
} from './support/member360';
import { answerMembers } from './support/members';
import { answerRbac } from './support/rbac';
import { mockSystem } from './support/shell';

// Resolve duplicate (MOD-05-ADM, P-0696; MOD-05 plan §4.1 rule 16, TRX-473): from the Actions
// menu or an identity link; which account closes is the admin's explicit choice; the confirm step
// names both members by nickname and id and asks for the closed account's short id; a second admin
// approves. Without ban rights only an innocent duplicate can be closed (coordinator, 20 Dec 2026).

const MERGER = ['users.read', 'users.ban', 'users.merge'];
const SELF_SHORT = M360.slice(-8);
const OTHER_SHORT = OTHER.slice(-8);

const open = async (
  page: Page,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  duplicates: Parameters<typeof answerDuplicates>[1] = {},
  path = `/members/${M360}`,
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: MERGER, ...initial });
  answerRbac(console);
  answerApprovals(console);
  answerMembers(console);
  answerMember360(console);
  answerMemberActions(console);
  answerDuplicates(console, duplicates);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};

const fromMenu = async (page: Page) => {
  await page.getByTestId('member_actions.open').click();
  await page.getByTestId('member_actions.resolve_duplicate').click();
  await expect(page.getByTestId('duplicates.dialog')).toBeVisible();
};

const options = (page: Page, id: string) =>
  page.getByTestId(id).locator('option').allTextContents();

test.describe('resolve duplicate (P-0696)', () => {
  test('ban evasion from the menu: the side is chosen, both accounts are named, the short id is typed', async ({
    page,
  }) => {
    const console = await open(page);
    await fromMenu(page);
    await expect(page.getByTestId('duplicates.self')).toHaveText(
      `This account: Adaeze · …${SELF_SHORT}`,
    );
    const review = page.getByTestId('duplicates.review');
    await expect(review).toBeDisabled();
    await expect(page.getByTestId('duplicates.close')).toBeDisabled();

    await page.getByTestId('duplicates.other_id').fill(OTHER.toUpperCase());
    await expect(page.getByTestId('duplicates.other')).toHaveText(
      `Other account: Kofi · …${OTHER_SHORT}`,
    );
    // Never preset: the admin chooses which account closes.
    await expect(page.getByTestId('duplicates.close')).toHaveValue('');
    await expect(review).toBeDisabled();
    await page.getByTestId('duplicates.close').selectOption('this');
    await expect
      .poll(() => options(page, 'duplicates.outcome'))
      .toEqual(['Choose…', 'Ban evasion: ban it', 'Innocent duplicate: delete it after 14 days']);
    await page.getByTestId('duplicates.outcome').selectOption('ban_evasion');
    // This member's options (M360): the reasons a ban may use, the under-18 one among them.
    await expect
      .poll(() => options(page, 'duplicates.reason_code'))
      .toEqual(['Choose…', 'harassment', 'minor']);
    await expect(review).toBeDisabled();
    await page.getByTestId('duplicates.reason_code').selectOption('harassment');
    await review.click();

    const confirm = page.getByRole('alertdialog');
    await expect(confirm.getByTestId('duplicates.summary_keep')).toHaveText(
      `Keep: Kofi · …${OTHER_SHORT} (${OTHER})`,
    );
    await expect(confirm.getByTestId('duplicates.summary_close')).toHaveText(
      `Close by a ban (harassment): Adaeze · …${SELF_SHORT} (${M360})`,
    );
    await confirm.getByRole('textbox', { name: /Reason/ }).fill('Same device as a banned account');
    const send = confirm.getByRole('button', { name: 'Send for approval' });
    await expect(send).toBeDisabled();
    // The other account's short id does not unlock it: only the one that closes.
    await confirm.getByRole('textbox', { name: /short id/ }).fill(OTHER_SHORT);
    await expect(send).toBeDisabled();
    await confirm.getByRole('textbox', { name: /short id/ }).fill(SELF_SHORT);
    await send.click();
    await expect(page.getByText('Sent for approval.', { exact: false })).toBeVisible();

    expect(console.sent('POST /admin/v1/members/duplicates/resolve')).toEqual([
      {
        keep_id: OTHER,
        close_id: M360,
        outcome: 'ban_evasion',
        reason_code: 'harassment',
        reason: 'Same device as a banned account',
      },
    ]);
    expect(console.keys('POST /admin/v1/members/duplicates/resolve')[0]).toMatch(/.+/);
  });

  test('from an identity link: the other account is filled in; Back keeps the choices', async ({
    page,
  }) => {
    const console = await open(page, {}, {}, `/members/${M360}?tab=safety`);
    const links = page.getByTestId('member360.resolve_duplicate');
    // Only the link whose other account is shown offers it.
    await expect(links).toHaveCount(1);
    await links.click();
    await expect(page.getByTestId('duplicates.other_id')).toHaveValue(OTHER);
    await expect(page.getByTestId('duplicates.other')).toContainText('Kofi');
    await page.getByTestId('duplicates.close').selectOption('other');
    // The other account's options: a ban reason of its own.
    await page.getByTestId('duplicates.outcome').selectOption('innocent');
    await expect(page.getByText('can object within 14 days')).toBeVisible();
    await page.getByTestId('duplicates.review').click();
    const confirm = page.getByRole('alertdialog');
    await expect(confirm.getByTestId('duplicates.summary_close')).toHaveText(
      `Close by deletion after 14 days: Kofi · …${OTHER_SHORT} (${OTHER})`,
    );
    await confirm.getByRole('button', { name: 'Back' }).click();
    await expect(page.getByTestId('duplicates.close')).toHaveValue('other');
    await page.getByTestId('duplicates.review').click();
    await confirm.getByRole('textbox', { name: /Reason/ }).fill('Two sign-ups, same person');
    await confirm.getByRole('textbox', { name: /short id/ }).fill(OTHER_SHORT);
    await confirm.getByRole('button', { name: 'Send for approval' }).click();
    await expect(page.getByText('Sent for approval.', { exact: false })).toBeVisible();
    expect(console.sent('POST /admin/v1/members/duplicates/resolve')).toEqual([
      { keep_id: M360, close_id: OTHER, outcome: 'innocent', reason: 'Two sign-ups, same person' },
    ]);
  });

  // The sanction options answer to any of users.restrict, users.suspend or users.ban, and their
  // allowed_actions follow the reason, not the admin: users.ban itself decides (review of #697).
  for (const [label, extra, banRights] of [
    ['no sanction permission (the options answer 403)', [], false],
    ['users.suspend but not users.ban (the options would answer 200)', ['users.suspend'], true],
  ] as const) {
    test(`without users.ban only an innocent duplicate is offered: ${label}`, async ({ page }) => {
      const console = await open(
        page,
        { permissions: ['users.read', 'users.merge', ...extra] },
        { banRights },
      );
      await fromMenu(page);
      await page.getByTestId('duplicates.other_id').fill(OTHER);
      await page.getByTestId('duplicates.close').selectOption('other');
      await expect(
        page.getByText('You cannot ban members, so only an innocent duplicate can be closed here.'),
      ).toBeVisible();
      expect(await options(page, 'duplicates.outcome')).toEqual([
        'Choose…',
        'Innocent duplicate: delete it after 14 days',
      ]);
      await expect(page.getByTestId('duplicates.reason_code')).toHaveCount(0);
      // Not even asked for: the reasons are of no use without users.ban.
      expect(console.state.calls.filter((call) => call.path.endsWith('/sanction-options'))).toEqual(
        [],
      );
    });
  }

  for (const [resolve, message] of [
    [
      'illegal_state',
      'This cannot be done now: the account may already be banned or scheduled for deletion, or closing an innocent duplicate is not available yet.',
    ],
    ['not_found', 'One of the two accounts does not exist or is outside your scope.'],
  ] as const) {
    test(`a ${resolve} refusal is shown in the dialog, the choices kept`, async ({ page }) => {
      await open(page, {}, { resolve });
      await fromMenu(page);
      await page.getByTestId('duplicates.other_id').fill(OTHER);
      await page.getByTestId('duplicates.close').selectOption('other');
      await page.getByTestId('duplicates.outcome').selectOption('innocent');
      await page.getByTestId('duplicates.review').click();
      const confirm = page.getByRole('alertdialog');
      await confirm.getByRole('textbox', { name: /Reason/ }).fill('Two sign-ups, same person');
      await confirm.getByRole('textbox', { name: /short id/ }).fill(OTHER_SHORT);
      await confirm.getByRole('button', { name: 'Send for approval' }).click();
      await expect(page.getByTestId('duplicates.refusal')).toHaveText(message);
      await expect(page.getByTestId('duplicates.close')).toHaveValue('other');
    });
  }

  test('this account, an unknown id and a short id are refused before anything is sent', async ({
    page,
  }) => {
    const console = await open(page);
    await fromMenu(page);
    const other = page.getByTestId('duplicates.other_id');
    await other.fill(M360);
    await expect(page.getByText('That is this account. Enter the other one.')).toBeVisible();
    await other.fill('0191a2b3-c4d5-7e6f-8a9b-00000000dead');
    await expect(page.getByText('No member with this id that you can see.')).toBeVisible();
    await other.fill('0191a2b3-c4d5-7e6f-8a9b-1111aaaa222');
    await expect(page.getByTestId('duplicates.close')).toBeDisabled();
    await expect(page.getByTestId('duplicates.review')).toBeDisabled();
    // The lookup is a directory search by short id: never a URL with a whole id or contact.
    const searches = console.state.calls.filter(
      (call) => call.method === 'GET' && call.path === '/admin/v1/members',
    );
    expect(searches.map((call) => new URLSearchParams(call.query).get('q'))).toEqual(['0000dead']);
    expect(console.sent('POST /admin/v1/members/duplicates/resolve')).toEqual([]);
  });

  test('not offered without users.merge, nor from an identity link', async ({ page }) => {
    await open(
      page,
      { permissions: ['users.read', 'users.ban'] },
      {},
      `/members/${M360}?tab=safety`,
    );
    await page.getByTestId('member_actions.open').click();
    await expect(page.getByTestId('member_actions.ban')).toBeVisible();
    await expect(page.getByTestId('member_actions.resolve_duplicate')).toHaveCount(0);
    await expect(page.getByTestId('member360.section-identity_links')).toBeVisible();
    await expect(page.getByTestId('member360.resolve_duplicate')).toHaveCount(0);
  });

  test('below 1024 px the record is read-only: no Resolve duplicate', async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 900 });
    await open(page, {}, {}, `/members/${M360}?tab=safety`);
    await expect(page.getByTestId('member360.section-identity_links')).toBeVisible();
    await expect(page.getByTestId('member360.resolve_duplicate')).toHaveCount(0);
    await expect(page.getByTestId('member_actions.open')).toHaveCount(0);
  });
});
