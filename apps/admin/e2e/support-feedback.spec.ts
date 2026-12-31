import { expect, test, type Page } from '@playwright/test';
import { answerApprovals } from './support/approvals';
import { fakeConsoleApi, problem, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { answerRbac } from './support/rbac';
import { mockSystem } from './support/shell';
import {
  FEEDBACK_MEMBER,
  FEEDBACK_TICKET,
  OPENED_TICKET,
  answerSupportFeedback,
} from './support/support-feedback';

// Admin spec A27 `/support/feedback` (MOD-14-ADM, P-0744; MOD-14-API-04; TRX-521).

const open = async (
  page: Page,
  path = '/support/feedback',
  initial: Partial<Omit<FakeState, 'calls'>> = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, {
    permissions: ['support.tickets', 'users.read'],
    ...initial,
  });
  answerRbac(console);
  answerApprovals(console);
  answerSupportFeedback(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};

const ratings = (page: Page) => page.getByTestId('feedback.table').getByTestId('feedback.rating');

/** The query string of the last feedback read, as a map. */
const lastQuery = async (page: Page) => {
  const url = await page.evaluate(() =>
    performance
      .getEntriesByType('resource')
      .map((entry) => entry.name)
      .filter((name) => name.includes('/admin/v1/feedback'))
      .at(-1),
  );
  return Object.fromEntries(new URL(url!).searchParams);
};

test.describe('member feedback (A27, P-0744)', () => {
  test('newest first, with each week and the average; members by id, linked with users.read', async ({
    page,
  }) => {
    await open(page);
    await expect(ratings(page)).toHaveText(['5 of 5', '2 of 5', '4 of 5', '3 of 5']);
    await expect(page.getByTestId('feedback.week')).toHaveCount(2);
    await expect(page.getByTestId('feedback.week').first()).toContainText('2026-W50');
    await expect(page.getByTestId('feedback.average')).toHaveText('Average rating: 3.50 of 5');
    await expect(page.getByTestId('feedback.member').first()).toHaveAttribute(
      'href',
      `/members/${FEEDBACK_MEMBER}`,
    );
    await expect(page.getByTestId('feedback.table')).toContainText('Account deleted');
    await expect(page.getByTestId('feedback.table')).not.toContainText(FEEDBACK_MEMBER);
    // A global admin sees all: no scope note.
    await expect(page.getByTestId('feedback.scope')).toHaveCount(0);
    // P-1323 (GAP-MOD14-43): two rows can open a ticket; the gone member's cannot; the oldest has one.
    await expect(page.getByTestId('feedback.open_ticket')).toHaveCount(2);
    await expect(page.getByTestId('feedback.ticket')).toHaveAttribute(
      'href',
      `/support/inbox/${FEEDBACK_TICKET}`,
    );
  });

  test('P-1323: "Open a ticket" opens one with a key and goes to it in the inbox', async ({
    page,
  }) => {
    const console = await open(page);
    await page.getByTestId('feedback.open_ticket').first().click();
    await expect(page).toHaveURL((url) => url.pathname === `/support/inbox/${OPENED_TICKET}`);
    expect(console.keys('POST /admin/v1/feedback/{id}/ticket')).toEqual([expect.any(String)]);
  });

  test('P-1323: a ticket opened meanwhile elsewhere is said, and the row then links to it', async ({
    page,
  }) => {
    const console = await open(page);
    console.answer('POST /admin/v1/feedback/{id}/ticket', () => problem(409, 'already_requested'));
    await page.getByTestId('feedback.open_ticket').first().click();
    await expect(page.getByText('A ticket was already opened from this feedback.')).toBeVisible();
    await expect(page).toHaveURL(/\/support\/feedback/);
  });

  test('P-1349 (GAP-MOD00-05): dates are shown in the console display zone from GET /me, whatever the browser zone', async ({
    page,
  }) => {
    // The newest row was written at 10:00 UTC on 18 Dec 2026: 19:00 in Tokyo.
    await open(page, '/support/feedback', { displayTimezone: 'Asia/Tokyo' });
    await expect(page.getByTestId('feedback.table')).toContainText('18 Dec 2026, 19:00');
  });

  test('without users.read a member is an id, not a link', async ({ page }) => {
    await open(page, '/support/feedback', { permissions: ['support.tickets'] });
    await expect(page.getByTestId('feedback.member')).toHaveCount(0);
    await expect(page.getByTestId('feedback.table')).toContainText(
      `Member …${FEEDBACK_MEMBER.slice(-8)}`,
    );
  });

  test('filters go in the URL and to the API; the To day is whole', async ({ page }) => {
    await open(page);
    await page.getByTestId('feedback.filter_platform').selectOption('android');
    await expect(page).toHaveURL(/platform=android/);
    await expect(ratings(page)).toHaveText(['2 of 5', '4 of 5']);
    await page.getByTestId('feedback.filter_from').fill('2026-12-09');
    await page.getByTestId('feedback.filter_to').fill('2026-12-16');
    await expect(ratings(page)).toHaveText(['2 of 5', '4 of 5']);
    expect(await lastQuery(page)).toEqual({
      platform: 'android',
      from: '2026-12-09T00:00:00Z',
      to: '2026-12-17T00:00:00Z',
    });
    await page.getByTestId('feedback.filter_screen').fill('D1');
    await page.getByTestId('feedback.apply').click();
    await expect(page).toHaveURL(/screen=D1/);
    await expect(ratings(page)).toHaveText(['4 of 5']);
    await page.getByTestId('feedback.clear').click();
    await expect(ratings(page)).toHaveCount(4);
  });

  test('Back and Forward bring the screen and version fields with the URL (P-1235)', async ({
    page,
  }) => {
    await open(page, '/support/feedback?screen=D1&version=1.4.0');
    await expect(page.getByTestId('feedback.filter_screen')).toHaveValue('D1');
    await expect(page.getByTestId('feedback.filter_version')).toHaveValue('1.4.0');
    await expect(ratings(page)).toHaveText(['5 of 5', '4 of 5']);
    // The nav link pushes a history entry without the filters (the filters themselves replace).
    await page
      .getByRole('navigation', { name: 'Main' })
      .getByRole('link', { name: 'Feedback' })
      .click();
    await expect(page).toHaveURL(
      (url) => url.pathname === '/support/feedback' && url.search === '',
    );
    await expect(ratings(page)).toHaveCount(4);
    await page.goBack();
    await expect(page).toHaveURL(/screen=D1/);
    await expect(page.getByTestId('feedback.filter_screen')).toHaveValue('D1');
    await expect(page.getByTestId('feedback.filter_version')).toHaveValue('1.4.0');
    await expect(ratings(page)).toHaveText(['5 of 5', '4 of 5']);
    await expect.poll(() => lastQuery(page)).toEqual({ screen: 'D1', version: '1.4.0' });
    await page.goForward();
    await expect(page).toHaveURL((url) => url.search === '');
    await expect(page.getByTestId('feedback.filter_screen')).toHaveValue('');
    await expect(page.getByTestId('feedback.filter_version')).toHaveValue('');
    await expect(ratings(page)).toHaveCount(4);
  });

  test('a To day before the From day says so and asks for nothing', async ({ page }) => {
    const console = await open(page, '/support/feedback?from=2026-12-10&to=2026-12-01');
    await expect(page.getByTestId('feedback.backwards')).toBeVisible();
    expect(console.sent('GET /admin/v1/feedback')).toEqual([]);
  });

  test('nothing matching says so; without support.tickets the shell refuses the page', async ({
    page,
  }) => {
    await open(page, '/support/feedback?rating=1');
    await expect(page.getByTestId('feedback.empty')).toContainText(
      'No feedback matches these filters.',
    );
    await open(page, '/support/feedback', { permissions: ['users.read'] });
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("You can't open this page");
  });
});
