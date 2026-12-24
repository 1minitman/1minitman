import { expect, test, type Page } from '@playwright/test';
import { answerApprovals } from './support/approvals';
import { WIDTHS, violations } from './support/axe';
import { fakeConsoleApi, type FakeConsole, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { M360, answerMember360 } from './support/member360';
import { answerMembers } from './support/members';
import { answerRbac } from './support/rbac';
import { mockSystem } from './support/shell';

// Admin spec A10 `/members/{id}?tab=support` (MOD-14-ADM-05, P-0895; ruling R6; TRX-670): the
// Support tab shows the member's tickets, feedback and help-article votes in the shape
// `GET /admin/v1/members/{id}/support` answers for rows written through MOD-14's member routes
// (`member-360-support.integration.test.ts` holds the API to that on PostgreSQL): each ticket's
// reference, channel, topic, article, status and dates, its contact address masked and an in-app
// ticket's empty; the feedback's rating, text, screen, platform and version; each vote's article,
// answer and whether chat was opened. Empty sections say so. Needs support.tickets.

const SUPPORT = ['users.read', 'support.tickets'];
const ARTICLE = '0191a2b3-c4d5-7e6f-8a9b-5a0000000001';
const OTHER_ARTICLE = '0191a2b3-c4d5-7e6f-8a9b-5a0000000002';
const at = '2026-12-20T09:00:00.000Z';
const page = (items: object[]) => ({ items, next_cursor: null });

const ticket = (over: object) => ({
  public_ref: 'S-1042',
  channel: 'in_app_chat',
  topic_key: 'privacy',
  help_article_id: ARTICLE,
  subject: null,
  contact_email: null,
  status: 'pending_agent',
  priority: 0,
  assigned_admin_id: null,
  first_response_at: null,
  reply_due_at: '2026-12-20T11:00:00.000Z',
  solved_at: null,
  csat: null,
  merged_into_id: null,
  created_at: at,
  updated_at: at,
  ...over,
});

const filled = {
  tab: 'support',
  sections: {
    tickets: page([
      ticket({}),
      ticket({
        public_ref: 'S-1041',
        channel: 'web_form',
        topic_key: 'billing',
        help_article_id: null,
        subject: 'Charged twice',
        contact_email: 'm***@e***.test',
        status: 'solved',
        solved_at: '2026-12-19T15:00:00.000Z',
        csat: 5,
      }),
    ]),
    feedback: page([
      {
        rating: 4,
        text: 'Smooth sign-up',
        screen_code: 'H1',
        platform: 'android',
        app_version: '1.4.0',
        created_at: at,
      },
    ]),
    help_votes: page([
      { article_id: ARTICLE, helpful: false, opened_chat: true, created_at: at },
      { article_id: OTHER_ARTICLE, helpful: true, opened_chat: false, created_at: at },
    ]),
  },
};

const empty = {
  tab: 'support',
  sections: { tickets: page([]), feedback: page([]), help_votes: page([]) },
};

const open = async (
  page: Page,
  body: object = filled,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  theme?: 'light' | 'dark',
) => {
  await page.addInitScript((value) => {
    if (value) localStorage.setItem('mm-theme', value);
  }, theme);
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: SUPPORT, ...initial });
  answerRbac(console);
  answerApprovals(console);
  answerMembers(console);
  answerMember360(console);
  answerSupportTab(console, body);
  await page.goto(`/members/${M360}?tab=support`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};

const answerSupportTab = (console: FakeConsole, body: object) =>
  console.answer(`GET /admin/v1/members/${M360}/support`, () => ({ status: 200, json: body }));

/** A row's value under the label `name` (the section view's `dt` / `dd` pairs), matched exactly. */
const field = (row: ReturnType<Page['locator']>, name: string) =>
  row.locator(`xpath=.//dt[normalize-space(.)="${name}"]/following-sibling::dd[1]`);

test.describe('the Member 360 Support tab (A10, P-0895)', () => {
  test("tickets, feedback and votes as the API answers them; the address masked, an in-app ticket's empty", async ({
    page,
  }) => {
    const console = await open(page);
    await expect(page.getByTestId('member360.tab-support')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(console.sent(`GET /admin/v1/members/${M360}/support`)).toHaveLength(1);

    const tickets = page.getByTestId('member360.section-tickets').getByTestId('member360.row');
    await expect(tickets).toHaveCount(2);
    const open1 = tickets.nth(0);
    await expect(field(open1, 'public ref')).toHaveText('S-1042');
    await expect(field(open1, 'channel')).toHaveText('in_app_chat');
    await expect(field(open1, 'topic key')).toHaveText('privacy');
    await expect(field(open1, 'help article id')).toContainText(ARTICLE);
    await expect(field(open1, 'status')).toHaveText('pending_agent');
    await expect(field(open1, 'contact email')).toHaveText('—');
    const solved = tickets.nth(1);
    await expect(field(solved, 'public ref')).toHaveText('S-1041');
    await expect(field(solved, 'subject')).toHaveText('Charged twice');
    await expect(field(solved, 'contact email')).toHaveText('m***@e***.test');
    await expect(field(solved, 'status')).toHaveText('solved');
    await expect(field(solved, 'csat')).toHaveText('5');
    // A ticket's address has no Reveal control.
    await expect(
      page.getByTestId('member360.section-tickets').getByRole('button', { name: /Reveal/ }),
    ).toHaveCount(0);

    const feedback = page.getByTestId('member360.section-feedback').getByTestId('member360.row');
    await expect(feedback).toHaveCount(1);
    await expect(field(feedback, 'rating')).toHaveText('4');
    await expect(field(feedback, 'text')).toHaveText('Smooth sign-up');
    await expect(field(feedback, 'screen code')).toHaveText('H1');
    await expect(field(feedback, 'platform')).toHaveText('android');
    await expect(field(feedback, 'app version')).toHaveText('1.4.0');

    const votes = page.getByTestId('member360.section-help_votes').getByTestId('member360.row');
    await expect(votes).toHaveCount(2);
    await expect(field(votes.nth(0), 'article id')).toContainText(ARTICLE);
    await expect(field(votes.nth(0), 'helpful')).toHaveText('No');
    await expect(field(votes.nth(0), 'opened chat')).toHaveText('Yes');
    await expect(field(votes.nth(1), 'helpful')).toHaveText('Yes');
    // Never a device hash.
    await expect(page.locator('main')).not.toContainText(/device hash/i);
  });

  test('a member with no support history: each section says it is empty', async ({ page }) => {
    await open(page, empty);
    await expect(page.getByTestId('member360.section-tickets')).toContainText('Nothing in tickets');
    await expect(page.getByTestId('member360.section-feedback')).toContainText(
      'Nothing in feedback',
    );
    await expect(page.getByTestId('member360.section-help_votes')).toContainText(
      'Nothing in help votes',
    );
    await expect(page.getByTestId('member360.row')).toHaveCount(0);
  });

  test('without support.tickets there is no Support tab; a direct link names the permission', async ({
    page,
  }) => {
    const console = await open(page, filled, { permissions: ['users.read'] });
    await expect(page.getByTestId('member360.no-access')).toContainText('support.tickets');
    await page.goto(`/members/${M360}`);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByTestId('member360.tab-support')).toHaveCount(0);
    expect(console.sent(`GET /admin/v1/members/${M360}/support`)).toHaveLength(0);
  });

  for (const theme of ['light', 'dark'] as const) {
    test(`no axe violations on the Support tab at every width (${theme})`, async ({ page }) => {
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 900 });
        await open(page, filled, {}, theme);
        await expect(page.getByTestId('member360.section-tickets')).toBeVisible();
        expect(await violations(page)).toEqual([]);
      }
    });
  }
});
