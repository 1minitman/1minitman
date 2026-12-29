import { expect, test, type Page } from '@playwright/test';
import { answerApprovals } from './support/approvals';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { answerRbac } from './support/rbac';
import { REPORT_CASE, answerSafetyCases } from './support/safety-cases';
import {
  GONE_REPORT,
  OPEN_REPORT,
  RESOLVED_REPORT,
  TRIAGED_REPORT,
  answerSafetyReports,
} from './support/safety-reports';
import { mockSystem } from './support/shell';

// Admin spec A14 `/safety/reports` and `/safety/reports/:id` (MOD-09-ADM-02, P-0791; MOD-09 plan
// rules 16–18; TRX-566): the list, triage, resolve, duplicate, the evidence viewer and the
// priority words (GAP-MOD09-08).

const TRIAGER = ['reports.read', 'reports.action', 'conversations.read_reported', 'cases.read'];

const open = async (
  page: Page,
  path = '/safety/reports',
  initial: Partial<Omit<FakeState, 'calls'>> = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: TRIAGER, ...initial });
  answerRbac(console);
  answerApprovals(console);
  answerSafetyCases(console);
  const fake = answerSafetyReports(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return { console, ...fake };
};

const refs = (page: Page) => page.getByTestId('reports.table').getByTestId('reports.ref');
const PATCH = `PATCH /admin/v1/reports/${OPEN_REPORT}`;
const EVIDENCE = `POST /admin/v1/reports/${OPEN_REPORT}/evidence`;

const openEvidence = async (page: Page, reason = 'Checking the threats in the chat') => {
  await page.getByTestId('evidence.open').click();
  await page.getByRole('textbox', { name: /Why you need to see it/ }).fill(reason);
  await page.getByRole('alertdialog').getByRole('button', { name: 'Open evidence' }).click();
  await expect(page.getByTestId('evidence.viewer')).toBeVisible();
};

test.describe('reports (A14, P-0791)', () => {
  test('the list: newest first; severity as number and word; status words; the API’s overdue flag; the nav item', async ({
    page,
  }) => {
    await open(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Reports');
    await expect(refs(page)).toHaveText(['R-1042', 'R-1043', 'R-1044']);
    const urgent = page.getByRole('row').filter({ hasText: 'R-1043' });
    await expect(urgent.getByTestId('reports.severity')).toHaveText('5');
    await expect(urgent.getByTestId('reports.severity_word')).toHaveText('Urgent');
    await expect(urgent.getByTestId('reports.status')).toHaveText('Triaged');
    await expect(urgent.getByTestId('queue.overdue')).toHaveText('Overdue');
    await expect(urgent.getByTestId('reports.reported')).toHaveText('Erased member');
    await expect(page.getByRole('link', { name: 'Reports' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  test('filters and the reference search live in the URL; a bad reference says so', async ({
    page,
  }) => {
    await open(page);
    await page.getByTestId('reports.status_filter').selectOption('dismissed');
    await expect(page).toHaveURL(/status=dismissed/);
    await expect(refs(page)).toHaveText(['R-1044']);
    await page.getByTestId('reports.status_filter').selectOption('');
    await page.getByTestId('reports.sort').selectOption('severity:desc');
    await expect(refs(page)).toHaveText(['R-1043', 'R-1042', 'R-1044']);
    await page.getByTestId('reports.find').fill('r-1043');
    await page.getByTestId('reports.find_go').click();
    await expect(page).toHaveURL(/public_ref=R-1043/);
    await expect(refs(page)).toHaveText(['R-1043']);
    await page.getByTestId('reports.find').fill('not a ref');
    await page.getByTestId('reports.find_go').click();
    await expect(page.getByTestId('reports.find_invalid')).toBeVisible();
  });

  test('Back and Forward bring the reference field with the URL (P-1235)', async ({ page }) => {
    await open(page, '/safety/reports?public_ref=R-1043');
    await expect(page.getByTestId('reports.find')).toHaveValue('R-1043');
    await expect(refs(page)).toHaveText(['R-1043']);
    // The nav link pushes a history entry without the reference (the filters themselves replace).
    await page
      .getByRole('navigation', { name: 'Main' })
      .getByRole('link', { name: 'Reports' })
      .click();
    await expect(page).toHaveURL((url) => url.pathname === '/safety/reports' && url.search === '');
    await expect(refs(page)).toHaveText(['R-1042', 'R-1043', 'R-1044']);
    await page.goBack();
    await expect(page).toHaveURL(/public_ref=R-1043/);
    await expect(page.getByTestId('reports.find')).toHaveValue('R-1043');
    await expect(refs(page)).toHaveText(['R-1043']);
    await page.goForward();
    await expect(page).toHaveURL((url) => url.search === '');
    await expect(page.getByTestId('reports.find')).toHaveValue('');
    await expect(refs(page)).toHaveText(['R-1042', 'R-1043', 'R-1044']);
  });

  test('a report: its details, the case link; the case header links back to it', async ({
    page,
  }) => {
    await open(page, `/safety/reports/${OPEN_REPORT}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('R-1042');
    await expect(page.getByTestId('report.details_text')).toHaveText(
      'Kept sending messages after I said stop.',
    );
    await expect(page.getByTestId('report.severity_word')).toHaveText('Normal');
    await page.getByTestId('report.case_link').click();
    await expect(page).toHaveURL(new RegExp(`/safety/cases/${REPORT_CASE}$`));
    await expect(page.getByTestId('case.priority_word')).toHaveText('Normal');
    await page.getByTestId('case.report_link').click();
    await expect(page).toHaveURL(new RegExp(`/safety/reports/${OPEN_REPORT}$`));
  });

  test('triage: only what changed, with If-Match as the API gave updated_at, a reason and a key', async ({
    page,
  }) => {
    const { console } = await open(page, `/safety/reports/${OPEN_REPORT}`);
    await page.getByTestId('report.triage_save').click();
    await expect(page.getByTestId('report.triage')).toContainText('Reason: write 5');
    expect(console.sent(PATCH)).toEqual([]);
    await page.getByTestId('report.triage_severity').selectOption('5');
    await page.getByTestId('report.triage_status').selectOption('in_review');
    await page.getByTestId('report.triage_reason').fill('Threats of violence');
    await page.getByTestId('report.triage_save').click();
    await expect(page.getByText('Report triaged.')).toBeVisible();
    // The fake answers 412 unless If-Match is "<updated_at>" exactly.
    expect(console.sent(PATCH)).toEqual([
      { severity: 5, status: 'in_review', reason: 'Threats of violence' },
    ]);
    expect(console.keys(PATCH)[0]).toMatch(/.+/);
    await expect(page.getByTestId('report.severity_word')).toHaveText('Urgent');
  });

  test('triage: changed elsewhere meanwhile is 412, and "Load the latest" shows it', async ({
    page,
  }) => {
    const { console, changeElsewhere } = await open(page, `/safety/reports/${OPEN_REPORT}`);
    changeElsewhere(OPEN_REPORT);
    await page.getByTestId('report.triage_status').selectOption('triaged');
    await page.getByTestId('report.triage_reason').fill('First look done');
    await page.getByTestId('report.triage_save').click();
    await expect(page.getByTestId('report.stale')).toBeVisible();
    expect(console.sent(PATCH)).toHaveLength(1);
    await page.getByRole('button', { name: 'Load the latest' }).click();
    await expect(page.getByTestId('report.severity_word')).toHaveText('High');
    await expect(page.getByTestId('report.triage_severity')).toHaveValue('4');
    await expect(page.getByTestId('report.stale')).toHaveCount(0);
  });

  test('resolve: an outcome, a resolution code from the reason list, a reason; then read-only', async ({
    page,
  }) => {
    const { console } = await open(page, `/safety/reports/${OPEN_REPORT}`);
    await page.getByTestId('report.resolution').selectOption('actioned');
    await page.getByTestId('report.resolution_code').selectOption('harassment');
    await page.getByTestId('report.resolve_reason').fill('Warned the member');
    await page.getByTestId('report.resolve_save').click();
    await expect(page.getByText('Report resolved.')).toBeVisible();
    const operation = `POST /admin/v1/reports/${OPEN_REPORT}/resolve`;
    expect(console.sent(operation)).toEqual([
      { resolution: 'actioned', resolution_code: 'harassment', reason: 'Warned the member' },
    ]);
    expect(console.keys(operation)[0]).toMatch(/.+/);
    await expect(page.getByTestId('report.status')).toContainText('Actioned');
    await expect(page.getByTestId('report.why_not')).toContainText('resolved');
    await expect(page.getByTestId('report.triage')).toHaveCount(0);
  });

  test('duplicate: an unknown reference is said before anything is sent; a known one links it', async ({
    page,
  }) => {
    const { console } = await open(page, `/safety/reports/${OPEN_REPORT}`);
    const operation = `POST /admin/v1/reports/${OPEN_REPORT}/duplicate`;
    await page.getByTestId('report.primary_ref').fill('R-9999');
    await page.getByTestId('report.duplicate_reason').fill('Same incident');
    await page.getByTestId('report.duplicate_save').click();
    await expect(page.getByTestId('report.duplicate')).toContainText(
      'No report has that reference',
    );
    expect(console.sent(operation)).toEqual([]);
    // P-0830: the report itself, however typed, is refused before any lookup or send.
    await page.getByTestId('report.primary_ref').fill(' 1042 ');
    await page.getByTestId('report.duplicate_save').click();
    await expect(page.getByTestId('report.duplicate')).toContainText(
      'A report can’t be a duplicate of itself.',
    );
    expect(console.sent(operation)).toEqual([]);
    await page.getByTestId('report.primary_ref').fill('r-1043');
    await page.getByTestId('report.duplicate_save').click();
    await expect(page.getByText('Report marked as a duplicate.')).toBeVisible();
    expect(console.sent(operation)).toEqual([
      { primary_report_id: TRIAGED_REPORT, reason: 'Same incident' },
    ]);
    await expect(page.getByTestId('report.primary_link')).toBeVisible();
  });

  test('a resolved report, a reader without reports.action, a report out of reach', async ({
    page,
  }) => {
    await open(page, `/safety/reports/${RESOLVED_REPORT}`);
    await expect(page.getByTestId('report.why_not')).toContainText('resolved');
    await page.goto(`/safety/reports/${GONE_REPORT}`);
    await expect(page.getByTestId('report.not_found')).toBeVisible();
  });

  test('read-only without reports.action; no evidence without conversations.read_reported', async ({
    page,
  }) => {
    await open(page, `/safety/reports/${OPEN_REPORT}`, { permissions: ['reports.read'] });
    await expect(page.getByTestId('report.why_not')).toContainText('not act on it');
    await expect(page.getByTestId('evidence.no_permission')).toBeVisible();
    await expect(page.getByTestId('evidence.open')).toHaveCount(0);
  });
});

test.describe('the evidence viewer (A14, P-0791; rules 16–17)', () => {
  test('a reason opens it once, with no key; roles not names; watermark; no download; closing drops it', async ({
    page,
  }) => {
    const { console } = await open(page, `/safety/reports/${OPEN_REPORT}`);
    await openEvidence(page);
    expect(console.sent(EVIDENCE)).toEqual([{ reason: 'Checking the threats in the chat' }]);
    expect(console.keys(EVIDENCE)).toEqual([null]);
    await expect(page.getByTestId('evidence.message')).toHaveCount(2);
    await expect(page.getByTestId('evidence.message').first()).toContainText('Reported member');
    await expect(page.getByTestId('evidence.message').first()).toContainText('Answer me now');
    await expect(page.getByTestId('evidence.media')).toHaveAttribute('draggable', 'false');
    await expect(page.getByTestId('evidence.viewer').locator('a')).toHaveCount(0);
    await expect(page.getByTestId('evidence.call')).toContainText('Rang, not answered');
    await expect(page.getByTestId('evidence.profile')).toContainText('Hello');
    await expect(page.getByTestId('evidence.watermark')).toContainText('Ada Admin');
    // Closing drops it: seeing it again is a new audited open, never a cached one.
    await page.getByTestId('evidence.close').click();
    await expect(page.getByTestId('evidence.viewer')).toHaveCount(0);
    await openEvidence(page, 'Second look after the call');
    expect(console.sent(EVIDENCE)).toHaveLength(2);
  });

  test('hidden or unfocused it blurs; focus alone does not show it, a click does', async ({
    page,
  }) => {
    await open(page, `/safety/reports/${OPEN_REPORT}`);
    await openEvidence(page);
    const content = page.getByTestId('evidence.content');
    await expect(content).toHaveAttribute('data-blurred', 'false');
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await expect(content).toHaveAttribute('data-blurred', 'true');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(content).toHaveAttribute('data-blurred', 'true');
    await page.getByTestId('evidence.reveal').click();
    await expect(content).toHaveAttribute('data-blurred', 'false');
  });

  test('it closes after the API’s idle minutes without activity', async ({ page }) => {
    await page.clock.install();
    await open(page, `/safety/reports/${OPEN_REPORT}`);
    await openEvidence(page);
    await page.clock.fastForward(9 * 60_000);
    await expect(page.getByTestId('evidence.viewer')).toBeVisible();
    await page.clock.fastForward(61_000);
    await expect(page.getByTestId('evidence.viewer')).toHaveCount(0);
  });

  test('a 503 (the open could not be recorded) shows no evidence', async ({ page }) => {
    const { state } = await open(page, `/safety/reports/${OPEN_REPORT}`);
    state.evidenceDown = true;
    await page.getByTestId('evidence.open').click();
    await page.getByRole('textbox', { name: /Why you need to see it/ }).fill('Checking the chat');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Open evidence' }).click();
    await expect(page.getByTestId('evidence.error')).toContainText('could not be recorded');
    await expect(page.getByTestId('evidence.viewer')).toHaveCount(0);
  });
});
