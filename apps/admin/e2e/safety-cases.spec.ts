import { expect, test, type Page } from '@playwright/test';
import { answerApprovals } from './support/approvals';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { answerRbac } from './support/rbac';
import {
  BADGE_CASE,
  GONE_CASE,
  MINE_CASE,
  OVERDUE_CASE,
  REPORT_CASE,
  SUBJECT,
  answerSafetyCases,
} from './support/safety-cases';
import { mockSystem } from './support/shell';

// Admin spec A14 `/safety/cases` (MOD-09-ADM-01a, P-0788; MOD-09 plan rules 13–15; TRX-563).

const REVIEWER = ['cases.read', 'cases.claim', 'users.read'];

const open = async (
  page: Page,
  path = '/safety/cases',
  initial: Partial<Omit<FakeState, 'calls'>> = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: REVIEWER, ...initial });
  answerRbac(console);
  answerApprovals(console);
  const queue = answerSafetyCases(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return { console, ...queue };
};

const priorities = (page: Page) => page.getByTestId('cases.table').getByTestId('cases.priority');
const refs = (page: Page) => page.getByTestId('cases.table').getByTestId('cases.report_ref');

test.describe('the case queue (A14, P-0788)', () => {
  test('the default order is the API’s: priority, then the soonest deadline; overdue is the API’s flag', async ({
    page,
  }) => {
    await open(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Cases');
    await expect(priorities(page)).toHaveText(['5', '4', '3', '3', '2', '1']);
    const overdue = page.getByRole('row').filter({ hasText: 'R-1043' });
    await expect(overdue.getByTestId('queue.overdue')).toHaveText('Overdue');
    await expect(page.getByTestId('cases.table').getByTestId('queue.overdue')).toHaveCount(1);
    await expect(page.getByRole('row').filter({ hasText: 'R-1044' })).toContainText('Tobi');
    await expect(page.getByRole('row').filter({ hasText: 'R-1045' })).toContainText('You');
  });

  test('tabs and filters live in the URL; the report-only filters show on the Report tab only', async ({
    page,
  }) => {
    await open(page);
    await expect(page.getByTestId('cases.context')).toHaveCount(0);
    await page.getByTestId('cases.tabs.badge_review').click();
    await expect(page).toHaveURL(/kind=badge_review/);
    await expect(priorities(page)).toHaveCount(1);
    // An erased member: no name, no link to the member.
    await expect(page.getByTestId('cases.subject')).toContainText('Erased member');
    await expect(page.getByTestId('cases.member')).toHaveCount(0);

    await page.getByTestId('cases.tabs.report').click();
    await expect(page.getByTestId('cases.context')).toBeVisible();
    await page.getByTestId('cases.claimed_filter').selectOption('me');
    await expect(page).toHaveURL(/claimed_by=me/);
    await expect(refs(page)).toHaveText(['R-1045']);
    await page.getByTestId('cases.claimed_filter').selectOption('');
    await page.getByTestId('cases.sort').selectOption('sla_due_at:asc');
    await expect(page).toHaveURL(/sort=sla_due_at%3Aasc|sort=sla_due_at:asc/);
    await expect(refs(page).first()).toHaveText('R-1043');
  });

  test('claim next: a reason (a suggestion kept), a key, the highest-priority unclaimed case opened', async ({
    page,
  }) => {
    const { console } = await open(page, '/safety/cases?kind=report');
    await page.getByTestId('cases.claim_next').click();
    const dialog = page.getByTestId('queue.claim-dialog');
    await dialog.getByTestId('queue.claim-suggestion').first().click();
    await expect(dialog.getByTestId('queue.claim-reason')).toHaveValue('Taking the next case');
    await dialog.getByTestId('queue.claim-confirm').click();
    await expect(page).toHaveURL(new RegExp(`/safety/cases/${OVERDUE_CASE}$`));
    await expect(page.getByTestId('case.claimed_by')).toHaveText('You');
    expect(console.sent('POST /admin/v1/cases/claim-next')).toEqual([
      { kind: 'report', reason: 'Taking the next case' },
    ]);
    expect(console.keys('POST /admin/v1/cases/claim-next')[0]).toMatch(/.+/);
  });

  test('a claim needs a reason: nothing is sent without one; with one, the case is claimed', async ({
    page,
  }) => {
    const { console } = await open(page);
    const row = page.getByRole('row').filter({ hasText: 'R-1042' });
    await row.getByTestId('cases.claim').click();
    const dialog = page.getByTestId('queue.claim-dialog');
    await dialog.getByTestId('queue.claim-confirm').click();
    await expect(dialog).toContainText('Enter a reason of at least 5 characters.');
    expect(console.sent(`POST /admin/v1/cases/${REPORT_CASE}/claim`)).toEqual([]);
    await dialog.getByTestId('queue.claim-reason').fill('Looking at this report now');
    await dialog.getByTestId('queue.claim-confirm').click();
    await expect(page).toHaveURL(new RegExp(`/safety/cases/${REPORT_CASE}$`));
    expect(console.sent(`POST /admin/v1/cases/${REPORT_CASE}/claim`)).toEqual([
      { reason: 'Looking at this report now' },
    ]);
  });

  test('claimed by someone else meanwhile: 409, said so, the list refreshed', async ({ page }) => {
    const { claimElsewhere } = await open(page);
    claimElsewhere(REPORT_CASE);
    const row = page.getByRole('row').filter({ hasText: 'R-1042' });
    await row.getByTestId('cases.claim').click();
    const dialog = page.getByTestId('queue.claim-dialog');
    await dialog.getByTestId('queue.claim-suggestion').last().click();
    await dialog.getByTestId('queue.claim-confirm').click();
    await expect(page.getByText('Another reviewer has claimed this case.')).toBeVisible();
    await expect(page.getByRole('row').filter({ hasText: 'R-1042' })).toContainText('Tobi');
    await expect(page).toHaveURL(/\/safety\/cases$/);
  });

  test('release my own claim, the reason optional; claim next with nothing left says so', async ({
    page,
  }) => {
    const { console } = await open(page);
    await page.getByRole('row').filter({ hasText: 'R-1045' }).getByTestId('cases.release').click();
    await page.getByTestId('queue.claim-confirm').click();
    await expect(page.getByText('Case released.')).toBeVisible();
    expect(console.sent(`POST /admin/v1/cases/${MINE_CASE}/release`)).toEqual([{}]);
    await expect(page.getByRole('row').filter({ hasText: 'R-1045' })).toContainText('Unclaimed');

    await page.getByTestId('cases.tabs.badge_review').click();
    // Wait for the tab's own list (one badge case) before claiming from it.
    await expect(priorities(page)).toHaveCount(1);
    await page.getByTestId('cases.table').getByTestId('cases.claim').click();
    await page.getByTestId('queue.claim-suggestion').first().click();
    await page.getByTestId('queue.claim-confirm').click();
    await expect(page).toHaveURL(new RegExp(`/safety/cases/${BADGE_CASE}$`));
    await page.goto('/safety/cases?kind=badge_review');
    await page.getByTestId('cases.claim_next').click();
    await page.getByTestId('queue.claim-suggestion').first().click();
    await page.getByTestId('queue.claim-confirm').click();
    await expect(page.getByText('Nothing left in this queue.')).toBeVisible();
  });

  test('without cases.claim: no claim buttons, a read-only note; with users.read the member links to Member 360', async ({
    page,
  }) => {
    await open(page, '/safety/cases', { permissions: ['cases.read'] });
    await expect(page.getByTestId('cases.claim')).toHaveCount(0);
    await expect(page.getByTestId('cases.release')).toHaveCount(0);
    await expect(page.getByTestId('cases.read_only')).toBeVisible();
    await expect(page.getByTestId('cases.member')).toHaveCount(0);
  });

  test('with users.read the member links to their page', async ({ page }) => {
    await open(page);
    await expect(page.getByTestId('cases.member').first()).toHaveAttribute(
      'href',
      `/members/${SUBJECT}`,
    );
  });

  test('a case that does not exist, or is out of scope, says so; without cases.read the shell refuses', async ({
    page,
  }) => {
    await open(page, `/safety/cases/${GONE_CASE}`);
    await expect(page.getByTestId('cases.not_found')).toBeVisible();
    await open(page, '/safety/cases', { permissions: ['users.read'] });
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("You can't open this page");
  });
});

// P-1247 (TRX-1021): the admin stream's case events read the queue and an open case again at once,
// well inside the 30-second timer, which stays until new cases are announced (P-1248).
test.describe('live updates (P-1247)', () => {
  const event = (type: string, data: object) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, data, at: new Date().toISOString() })}\n\n`;

  /** The queue with a stream that answers `events` once `release` is called. */
  const openWithStream = async (page: Page, path: string, events: string) => {
    await mockSystem(page);
    const console = await fakeConsoleApi(page, { permissions: REVIEWER });
    answerRbac(console);
    answerApprovals(console);
    answerSafetyCases(console);
    let release = () => {};
    const shown = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/admin/v1/stream', async (route) => {
      await shown;
      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body: `retry: 3600000\n\n${events}`,
      });
    });
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    return { console, release };
  };
  const reads = (console: { state: FakeState }, path: string) =>
    console.state.calls.filter((call) => call.method === 'GET' && call.path === path).length;

  test('another reviewer’s decision reads the queue again at once', async ({ page }) => {
    const { console, release } = await openWithStream(
      page,
      '/safety/cases',
      event('case.updated', { queue: 'report', case_ids: [REPORT_CASE], status: 'decided' }),
    );
    await expect(priorities(page).first()).toBeVisible();
    const before = reads(console, '/admin/v1/cases');
    release();
    // One read as the stream connects, one for the event.
    await expect
      .poll(() => reads(console, '/admin/v1/cases'), { timeout: 5_000 })
      .toBeGreaterThanOrEqual(before + 2);
  });

  test('connecting reads the queue once; the support inbox’s counts read nothing more', async ({
    page,
  }) => {
    const { console, release } = await openWithStream(
      page,
      '/safety/cases',
      event('queue.counts', { queue: 'support' }),
    );
    await expect(priorities(page).first()).toBeVisible();
    const before = reads(console, '/admin/v1/cases');
    release();
    await expect.poll(() => reads(console, '/admin/v1/cases'), { timeout: 5_000 }).toBe(before + 1);
    await page.waitForTimeout(1_500);
    expect(reads(console, '/admin/v1/cases')).toBe(before + 1);
  });
});
