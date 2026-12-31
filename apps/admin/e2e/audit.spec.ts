import { expect, test, type Page } from '@playwright/test';
import { answerApprovals } from './support/approvals';
import {
  DOWNLOAD_PATH,
  EXPORT_ID,
  ROW,
  answerAudit,
  answerExports,
  auditQueries,
  auditRows,
  chainRun,
  exportItem,
  type ExportFixture,
} from './support/audit';
import { WIDTHS, violations } from './support/axe';
import {
  ADMIN_ID,
  GOOD_CODE,
  OTHER_ADMIN_ID,
  fakeConsoleApi,
  forwardClock,
  type FakeConsole,
  type FakeState,
} from './support/console-api';
import { fontsReady } from './support/fonts';
import { answerRbac } from './support/rbac';
import { mockSystem } from './support/shell';

// Admin spec A07: the reads (MOD-01-ADM-05a): the audit log, one row and the tamper check;
// the export, my exports and Follow live (MOD-01-ADM-05b).
// `/admin/v1` is answered by `support/console-api.ts` with the made-up rows of
// `support/audit.ts`. Times are read in Lagos (UTC+1), the admin's own zone here.
test.use({ timezoneId: 'Africa/Lagos' });

const READER = ['audit.read', 'admins.read', 'roles.read'];

const open = async (
  page: Page,
  path: string,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  options: {
    theme?: 'light' | 'dark';
    exports?: Parameters<typeof answerExports>[1];
    /** Runs after the fakes are in place and before the page opens (a stream of its own). */
    before?: (console: FakeConsole) => Promise<void>;
  } & Parameters<typeof answerAudit>[1] = {},
) => {
  const { theme, exports, before, ...audit } = options;
  await page.addInitScript((value) => {
    if (value) localStorage.setItem('mm-theme', value);
  }, theme);
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: READER, ...initial });
  answerRbac(console);
  answerApprovals(console);
  answerAudit(console, audit);
  answerExports(console, exports);
  await before?.(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};

const record = (row: { created_at: string; id: string }) =>
  `/access/audit/${encodeURIComponent(row.created_at)}/${row.id}`;

test.describe('audit log', () => {
  test('opens on the last 24 hours, newest first, with who, what, on, why and the time', async ({
    page,
  }) => {
    const before = Date.now();
    const console = await open(page, '/access/audit');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Audit log');
    await expect(
      page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Audit log' }),
    ).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('combobox', { name: 'Period' })).toHaveValue('24h');

    const table = page.getByTestId('audit.table');
    await expect(table.getByRole('row')).toHaveCount(5);
    const first = table.getByRole('row').nth(1);
    await expect(first).toContainText('19 Nov 2026, 21:13:00');
    await expect(first).toContainText('approval.request');
    const reveal = table.getByRole('row', { name: /member\.pii\.reveal/ });
    await expect(reveal).toContainText('Ada Admin');
    await expect(reveal).toContainText('Safety escalation SE-312: calling back');
    await expect(reveal).toContainText('users.pii.read');
    await expect(reveal).toContainText('203.0.113.21');
    await expect(reveal.locator('time')).toHaveAttribute('title', '19 Nov 2026, 19:58:40 UTC');
    const job = table.getByRole('row', { name: /approval\.expire/ });
    await expect(job).toContainText('System');
    await expect(table.getByRole('row', { name: /Edit a role/ })).toContainText('Role');

    const [query] = auditQueries(console);
    expect(query?.get('sort')).toBe('created_at:desc');
    const span = Date.parse(query?.get('to') ?? '') - Date.parse(query?.get('from') ?? '');
    expect(span).toBe(86_400_000);
    expect(Date.parse(query?.get('to') ?? '')).toBeGreaterThanOrEqual(before);
  });

  test('P-1348 (GAP-MOD00-05): the time column and the range use the console display zone from GET /me; unset, the browser zone', async ({
    page,
  }) => {
    // The browser is in Lagos here (WAT); the admin setting names another zone.
    await open(page, '/access/audit', { displayTimezone: 'Asia/Tokyo' });
    await expect(page.getByRole('columnheader', { name: 'Time (GMT+9)' })).toBeVisible();
  });

  test('P-1348: with no display zone set, the browser zone stays', async ({ page }) => {
    await open(page, '/access/audit', { displayTimezone: null });
    await expect(page.getByRole('columnheader', { name: /^Time \((WAT|GMT\+1)\)$/ })).toBeVisible();
  });

  test('a wider range than the API allows says how many days it takes', async ({ page }) => {
    await open(page, '/access/audit?range=30d', {}, { maxDays: 7 });
    await expect(page.getByTestId('audit.range-refused')).toContainText(
      'Pick 7 days or fewer to search.',
    );
    await expect(page.getByTestId('audit.table')).toHaveCount(0);

    await page.getByRole('combobox', { name: 'Period' }).selectOption('7d');
    await expect(page.getByTestId('audit.range-refused')).toHaveCount(0);
    await expect(page.getByTestId('audit.table')).toBeVisible();
    await expect(page).toHaveURL(/range=7d/);
  });

  test('filters by action prefix and approval, as chips kept in the address', async ({ page }) => {
    const console = await open(page, '/access/audit');
    await page.getByRole('button', { name: 'More filters' }).click();
    const form = page.getByTestId('audit.filters');
    await form.getByTestId('audit.filter.action').fill('m');
    await form.getByTestId('audit.filter.approval_id').fill('apr_…4be2');
    await form.getByTestId('audit.filters-apply').click();
    await expect(form).toContainText('Type at least 2 characters of the action.');
    await expect(form).toContainText('Paste the whole approval id.');

    await form.getByTestId('audit.filter.action').fill('member.');
    await form.getByTestId('audit.filter.approval_id').fill('');
    await form.getByTestId('audit.filters-apply').click();
    await page.getByRole('button', { name: 'Close' }).click();
    await expect(page).toHaveURL(/action=member\./);
    const table = page.getByTestId('audit.table');
    await expect(table.getByRole('row')).toHaveCount(2);
    expect(auditQueries(console).at(-1)?.get('action')).toBe('member.');

    await page.getByRole('button', { name: 'Remove filter Action starts with: member.' }).click();
    await expect(table.getByRole('row')).toHaveCount(5);
  });

  test('finds a request id, and says when nothing matches', async ({ page }) => {
    await open(page, '/access/audit');
    await page.getByRole('searchbox', { name: 'Request id' }).fill('req_none');
    await expect(page.getByTestId('audit.empty')).toContainText('Nothing matches these filters');
    await expect(page).toHaveURL(/q=req_none/);
    await page.getByRole('button', { name: 'Clear all' }).click();
    await expect(page.getByTestId('audit.table').getByRole('row')).toHaveCount(5);
  });

  test('Clear all takes the search and the other filters off the address (P-1108)', async ({
    page,
  }) => {
    await open(page, '/access/audit?q=req_none&actor_kind=system');
    await page.getByRole('button', { name: 'Clear all' }).click();
    await expect(page).not.toHaveURL(/[?&](q|actor_kind)=/);
    await expect(page.getByRole('searchbox', { name: 'Request id' })).toHaveValue('');
  });

  test('oldest first is kept in the address and sent to the API', async ({ page }) => {
    const console = await open(page, '/access/audit?actor_kind=system');
    await expect(page.getByTestId('audit.table').getByRole('row')).toHaveCount(2);
    await page.getByTestId('audit.order').selectOption('asc');
    await expect(page).toHaveURL(/order=asc/);
    await expect.poll(() => auditQueries(console).at(-1)?.get('sort')).toBe('created_at:asc');
    expect(auditQueries(console).at(-1)?.get('actor_kind')).toBe('system');
  });

  test('shows as cards on a phone, read-only', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await open(page, '/access/audit');
    await expect(page.getByRole('link', { name: 'View member.pii.reveal' })).toBeVisible();
    await expect(page.getByRole('button', { name: /edit|delete/i })).toHaveCount(0);
  });
});

test.describe('audit record', () => {
  test('shows every column, what changed, and the hashes "Verified in chain"', async ({ page }) => {
    await open(page, record(ROW.approve));
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Edit a role');
    await expect(page.getByText('19 Nov 2026, 20:58:02 (19 Nov 2026, 19:58:02 UTC)')).toBeVisible();
    await expect(page.getByTestId('audit.reason')).toHaveText('Rename for the Accra team');
    const changes = page.getByRole('table', { name: 'Values before and after this change' });
    await expect(changes).toContainText('Accra reviewer');
    const facts = page.getByTestId('audit.facts');
    await expect(facts).toContainText('Bola Admin');
    await expect(facts).toContainText('roles.manage');
    await expect(facts).toContainText('req_7Hk2Q91c');
    await expect(facts).toContainText('Edge on Windows');
    await expect(page.getByTestId('audit.chain-status')).toHaveText('Verified in chain');
    await expect(page.getByTestId('audit.chain')).toContainText('sha256:4b1d…e92a');
    await expect(page.getByRole('button', { name: 'Copy row hash' })).toBeVisible();

    await page.getByTestId('audit.target').click();
    await expect(page).toHaveURL(/\/access\/roles\/00000000-0000-4000-8000-0000000005a2$/);
  });

  test('the raw record opens under its heading', async ({ page }) => {
    await open(page, record(ROW.approve));
    const raw = page.getByTestId('audit.raw');
    await expect(raw.getByRole('region')).toBeHidden();
    await raw.getByText('Raw record (for engineers)').click();
    await expect(raw).toContainText('"name": "Accra reviewer"');
  });

  test('links to its approval', async ({ page }) => {
    await open(page, record(ROW.approve));
    await page.getByTestId('audit.approval').click();
    await expect(page).toHaveURL(/\/access\/approvals\/00000000-0000-4000-8000-00000000a602$/);
  });

  test('a broken chain near the row says so', async ({ page }) => {
    await open(page, record(ROW.job), {}, { chain: 'broken' });
    await expect(page.getByTestId('audit.chain-status')).toHaveText('Chain broken near this row');
    await expect(page.getByTestId('audit.chain')).toContainText(
      'A security incident has been opened',
    );
    await expect(page.getByTestId('audit.facts')).toContainText('System');
  });

  test('a row newer than the last check is not checked yet', async ({ page }) => {
    await open(page, record(ROW.fresh), {}, { chain: 'unchecked' });
    await expect(page.getByTestId('audit.chain-status')).toHaveText('Not checked yet');
  });

  test('a row that is not there says so', async ({ page }) => {
    await open(page, '/access/audit/2026-11-19T19%3A58%3A02.000Z/1');
    await expect(page.getByText("This audit row doesn't exist.")).toBeVisible();
    await page.getByTestId('audit.back').click();
    await expect(page).toHaveURL(/\/access\/audit$/);
  });

  test('the list opens a row', async ({ page }) => {
    await open(page, '/access/audit');
    await page.getByRole('link', { name: 'View member.pii.reveal' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('member.pii.reveal');
  });
});

const VERIFIER = [...READER, 'audit.verify_chain'];
/** A day in Lagos, `YYYY-MM-DD`, `offset` days from today. */
const lagosDay = (offset: number) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos', dateStyle: 'short' }).format(
    new Date(Date.now() + offset * 86_400_000),
  );
const chainRunCalls = (console: FakeConsole) => console.sent('POST /admin/v1/audit/chain-runs');

test.describe('tamper check', () => {
  test('shows the last nightly run: period, rows, time taken, chain OK', async ({ page }) => {
    await open(page, '/access/audit/chain');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Tamper check');
    await expect(page.getByTestId('chain.result')).toHaveText('Chain OK');
    const run = page.getByTestId('chain.run');
    await expect(run).toContainText('Nightly check');
    await expect(run).toContainText('2 Nov 2026, 01:00:00 – 19 Nov 2026, 00:00:00');
    await expect(run).toContainText('30,118');
    await expect(run).toContainText('41 sec');
    await expect(page.getByTestId('chain.broken')).toHaveCount(0);
  });

  test('a broken chain names the first bad row and the incident', async ({ page }) => {
    await open(page, '/access/audit/chain', {}, { run: chainRun('broken') });
    await expect(page.getByTestId('chain.result')).toHaveText('Chain broken');
    await expect(page.getByTestId('chain.broken')).toContainText("Don't fix it here.");
    const run = page.getByTestId('chain.run');
    await expect(run).toContainText('17 Nov 2026, 03:12:00 · position 44790');
    await expect(run).toContainText("A row's hash doesn't match the row before it");
    await expect(run).toContainText('00000000-0000-4000-8000-00000005e042');
  });

  test('before the first run it says none has run', async ({ page }) => {
    await open(page, '/access/audit/chain', {}, { run: null });
    await expect(page.getByTestId('chain.none')).toContainText('No check has run yet');
  });

  test('"Verify range now" is not offered without audit.verify_chain', async ({ page }) => {
    await open(page, '/access/audit/chain');
    await expect(page.getByTestId('chain.run')).toBeVisible();
    await expect(page.getByTestId('chain.verify')).toHaveCount(0);
  });

  test('"Verify range now" files a check of whole days; the run shows apart, with who asked', async ({
    page,
  }) => {
    const rangeRuns = { next: 'filed' as const, done: [] as ReturnType<typeof chainRun>[] };
    const console = await open(
      page,
      '/access/audit/chain',
      { permissions: VERIFIER },
      { rangeRuns },
    );
    await expect(page.getByTestId('chain.range.run')).toHaveCount(0);
    await page.getByTestId('chain.verify').click();
    const dialog = page.getByRole('dialog', { name: 'Check a period now' });
    await expect(dialog).toContainText('Whole days in your time zone, up to now.');

    // Too long: the API's own limit, in the console's words.
    await dialog.getByTestId('chain.verify-from').fill(lagosDay(-9));
    await dialog.getByTestId('chain.verify-to').fill(lagosDay(0));
    await dialog.getByTestId('chain.verify-start').click();
    await expect(dialog.getByTestId('chain.verify-refusal')).toHaveText(
      'Pick 5 days or fewer to check.',
    );

    await dialog.getByTestId('chain.verify-from').fill(lagosDay(-3));
    await dialog.getByTestId('chain.verify-start').click();
    await expect(dialog.getByTestId('chain.verify-asked')).toContainText('Check requested');
    const sent = chainRunCalls(console).at(-1) as { from: string; to: string };
    // From the first day's midnight in Lagos, up to now (today is the last day).
    expect(new Date(sent.from).toISOString()).toBe(
      new Date(`${lagosDay(-3)}T00:00:00+01:00`).toISOString(),
    );
    expect(Date.parse(sent.to)).toBeLessThanOrEqual(Date.now());
    await dialog.getByTestId('chain.verify-close').click();

    const range = page.getByTestId('chain.range.run');
    await expect(range).toContainText('Latest range check');
    await expect(range).toContainText('Checked on request');
    await expect(range).toContainText('Asked by');
    await expect(range).toContainText('You');
    await expect(range).toContainText('412');
    await expect(page.getByTestId('chain.range.result')).toHaveText('Chain OK');
    // The nightly run is still shown on its own.
    await expect(page.getByTestId('chain.run')).toContainText('Nightly check');
  });

  test('the day fields are checked before anything is sent', async ({ page }) => {
    const rangeRuns = { next: 'filed' as const, done: [] as ReturnType<typeof chainRun>[] };
    const console = await open(
      page,
      '/access/audit/chain',
      { permissions: VERIFIER },
      { rangeRuns },
    );
    await page.getByTestId('chain.verify').click();
    const dialog = page.getByRole('dialog', { name: 'Check a period now' });
    await dialog.getByTestId('chain.verify-from').fill(lagosDay(-1));
    await dialog.getByTestId('chain.verify-to').fill(lagosDay(-2));
    await dialog.getByTestId('chain.verify-start').click();
    await expect(dialog).toContainText('The period must end after it starts.');
    await dialog.getByTestId('chain.verify-from').fill('');
    await dialog.getByTestId('chain.verify-start').click();
    await expect(dialog).toContainText('Pick a day.');
    expect(chainRunCalls(console)).toEqual([]);
  });

  test('a check already waiting is refused in words', async ({ page }) => {
    const rangeRuns = { next: 'waiting' as const, done: [] as ReturnType<typeof chainRun>[] };
    const console = await open(
      page,
      '/access/audit/chain',
      { permissions: VERIFIER },
      { rangeRuns },
    );
    await page.getByTestId('chain.verify').click();
    const dialog = page.getByRole('dialog', { name: 'Check a period now' });
    await dialog.getByTestId('chain.verify-start').click();
    await expect(dialog.getByTestId('chain.verify-refusal')).toHaveText(
      "A check is already waiting to start. Its result shows here when it's done.",
    );
    // Asking again for the same days sends the same body, so it keeps its request key.
    await dialog.getByTestId('chain.verify-start').click();
    await expect.poll(() => chainRunCalls(console).length).toBe(2);
    const [first, again] = chainRunCalls(console);
    expect(again).toEqual(first);
  });

  test("another admin's range check names them; one that didn't finish says to ask again", async ({
    page,
  }) => {
    const rangeRun = { ...chainRun('failed'), run_by: OTHER_ADMIN_ID };
    await open(page, '/access/audit/chain', {}, { rangeRun });
    const range = page.getByTestId('chain.range.run');
    await expect(range).toContainText('Bola Admin');
    await expect(range).toContainText("It isn't tried again on its own.");
    await expect(page.getByTestId('chain.range.result')).toHaveText("Didn't finish");
  });

  test('the audit log links to it', async ({ page }) => {
    await open(page, '/access/audit');
    await page.getByTestId('audit.chain-link').click();
    await expect(page).toHaveURL(/\/access\/audit\/chain$/);
  });
});

const EXPORTER = [...READER, 'audit.export'];
/** How often the console reads an export that is still building (`audit-export.tsx`). */
const BUILDING_POLL_MS = 5_000;
/** Moves the page's clock on one poll at a time until `shown` holds (at most a few polls). */
const nextPollsUntil = (page: Page, shown: () => Promise<void>) =>
  expect(async () => {
    await forwardClock(page, BUILDING_POLL_MS);
    await shown();
  }).toPass({ intervals: [0], timeout: 10_000 });
const exportCalls = (console: FakeConsole) => console.sent('POST /admin/v1/audit/exports');

test.describe('audit export', () => {
  test('exports the listed rows after "Confirm it\'s you", then downloads the ready file', async ({
    page,
  }) => {
    // The page's clock: the outcome is read again on the next poll, not after real seconds.
    await page.clock.install();
    const items: ExportFixture[] = [];
    const build = { done: false };
    const console = await open(
      page,
      '/access/audit?action=member.',
      { permissions: EXPORTER, recentlyVerified: false },
      { exports: { items, build } },
    );
    await page.getByTestId('audit.export').click();
    const dialog = page.getByRole('dialog', { name: 'Export the audit log' });
    await expect(dialog.getByTestId('audit.export-filters')).toContainText(
      'Action starts with: member.',
    );
    await expect(dialog).toContainText('always includes the tamper-check fingerprints');
    await dialog.getByTestId('audit.export-from').fill('2026-11-02');
    await dialog.getByTestId('audit.export-to').fill('2026-11-18');
    await dialog.getByTestId('audit.export-reason').fill('Why');
    await dialog.getByTestId('audit.export-start').click();
    await expect(dialog).toContainText('Write at least 5 characters.');
    expect(exportCalls(console)).toEqual([]);

    await dialog.getByTestId('audit.export-format').selectOption('jsonl');
    await dialog.getByTestId('audit.export-reason').fill('Regulator evidence for 2026');
    await dialog.getByTestId('audit.export-start').click();
    await expect(page.getByTestId('step-up')).toContainText('Needed to export the audit log.');
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();

    const outcome = page.getByTestId('audit.export-outcome');
    await expect(outcome).toContainText('Building your file…');
    build.done = true;
    // Read again on each poll while building, until the outcome shows it.
    await nextPollsUntil(page, () =>
      expect(outcome).toContainText('Your export is ready', { timeout: 1_000 }),
    );
    // P-1043 (TRX-819): the link's life is a key (at most an hour), so the copy names no number.
    await expect(outcome).toContainText(
      '30,118 rows · 5.2 MB · The download link works for a short time; ask for a new one when it ends.',
    );
    expect(exportCalls(console)).toEqual([
      {
        from: '2026-11-01T23:00:00.000Z',
        to: '2026-11-18T23:00:00.000Z',
        filters: { action: 'member.' },
        format: 'jsonl',
        reason: 'Regulator evidence for 2026',
      },
      {
        from: '2026-11-01T23:00:00.000Z',
        to: '2026-11-18T23:00:00.000Z',
        filters: { action: 'member.' },
        format: 'jsonl',
        reason: 'Regulator evidence for 2026',
      },
    ]);
    // The try before "Confirm it's you" and the one after carry one key.
    const keys = console.keys('POST /admin/v1/audit/exports');
    expect(keys[1]).toBe(keys[0]);

    await page.route(`**${DOWNLOAD_PATH}`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/csv',
        headers: { 'content-disposition': 'attachment; filename="audit.csv"' },
        body: 'chain_seq,prev_hash,row_hash\n',
      }),
    );
    const download = page.waitForEvent('download');
    await outcome.getByTestId('audit.export-download').click();
    expect((await download).suggestedFilename()).toBe('audit.csv');
    expect(console.sent('POST /admin/v1/exports/{id}/download-link')).toHaveLength(1);
  });

  test('more than a year is stopped before sending', async ({ page }) => {
    const console = await open(page, '/access/audit', { permissions: EXPORTER });
    await page.getByTestId('audit.export').click();
    const dialog = page.getByRole('dialog', { name: 'Export the audit log' });
    await dialog.getByTestId('audit.export-from').fill('2025-11-01');
    await dialog.getByTestId('audit.export-to').fill('2026-11-18');
    await dialog.getByTestId('audit.export-reason').fill('Regulator evidence for 2026');
    await dialog.getByTestId('audit.export-start').click();
    await expect(dialog).toContainText('Pick one year or less to export.');
    expect(exportCalls(console)).toEqual([]);
  });

  test('an export that fails says so', async ({ page }) => {
    await page.clock.install();
    await open(page, '/access/audit', { permissions: EXPORTER }, { exports: { after: 'failed' } });
    await page.getByTestId('audit.export').click();
    const dialog = page.getByRole('dialog', { name: 'Export the audit log' });
    await dialog.getByTestId('audit.export-reason').fill('Regulator evidence for 2026');
    await dialog.getByTestId('audit.export-start').click();
    await nextPollsUntil(page, () =>
      expect(page.getByTestId('audit.export-outcome')).toContainText("The export didn't finish", {
        timeout: 1_000,
      }),
    );
  });

  test('my exports list each state, with Download only when ready', async ({ page }) => {
    await page.route(`**${DOWNLOAD_PATH}`, (route) =>
      route.fulfill({
        status: 200,
        headers: { 'content-disposition': 'attachment; filename="audit.csv"' },
        body: '',
      }),
    );
    const console = await open(
      page,
      '/access/audit',
      { permissions: EXPORTER },
      {
        exports: {
          items: [
            exportItem(),
            exportItem({
              id: '00000000-0000-4000-8000-0000000e7a03',
              status: 'expired',
              created_at: '2026-11-10T09:00:00.000Z',
            }),
          ],
        },
      },
    );
    const mine = page.getByTestId('audit.exports');
    await expect(mine.getByRole('heading')).toHaveText('Your audit exports');
    await expect(mine).toContainText('Ready');
    await expect(mine).toContainText('Expired');
    await expect(mine.getByTestId('audit.exports-download')).toHaveCount(1);
    const download = page.waitForEvent('download');
    await mine.getByTestId('audit.exports-download').click();
    await download;
    expect(console.sent('POST /admin/v1/exports/{id}/download-link')).toHaveLength(1);
    expect(console.state.calls.some((call) => call.path.includes(EXPORT_ID))).toBe(true);
  });

  test('without audit.export there is no Export and no exports list', async ({ page }) => {
    await open(page, '/access/audit');
    await expect(page.getByTestId('audit.table')).toBeVisible();
    await expect(page.getByTestId('audit.export')).toHaveCount(0);
    await expect(page.getByTestId('audit.exports')).toHaveCount(0);
  });
});

test.describe('follow live', () => {
  test('a new row on the stream appears at the top, marked new', async ({ page }) => {
    const rows = auditRows();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const console = await open(
      page,
      '/access/audit',
      {},
      {
        rows,
        before: async () => {
          await page.route('**/admin/v1/stream', async (route) => {
            await gate;
            const data = {
              id: '44830',
              action: 'case.release',
              created_at: new Date().toISOString(),
            };
            await route.fulfill({
              status: 200,
              contentType: 'text/event-stream',
              body: `retry: 3600000\n\nevent: audit.appended\ndata: ${JSON.stringify({ type: 'audit.appended', data, at: data.created_at })}\n\n`,
            });
          });
        },
      },
    );
    const table = page.getByTestId('audit.table');
    await expect(table.getByRole('row')).toHaveCount(5);
    await page.getByTestId('audit.live').click();
    await expect(page.getByTestId('audit.live')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('audit.live-note')).toContainText('Following live.');
    const reads = auditQueries(console).length;

    rows.push({
      ...rows[0]!,
      id: '44830',
      created_at: '2026-11-19T20:14:02.000Z',
      action: 'case.release',
      reason: null,
    });
    release();
    await expect(table.getByRole('row')).toHaveCount(6);
    const fresh = table.getByRole('row').nth(1);
    await expect(fresh).toContainText('case.release');
    await expect(fresh).toContainText('New');
    await expect(page.getByTestId('audit.live-note')).toContainText(
      'New rows since you started following: 1.',
    );
    expect(auditQueries(console).length).toBeGreaterThan(reads);
  });

  test('a custom period cannot follow, and says why', async ({ page }) => {
    await open(page, '/access/audit?range=custom&from=2026-11-02&to=2026-11-18');
    await page.getByTestId('audit.live').click();
    await expect(page.getByTestId('audit.live-note')).toContainText(
      'Follow live needs a period that runs up to now.',
    );
  });

  test('only a super admin is offered it', async ({ page }) => {
    await open(page, '/access/audit', { roleKeys: ['reviewer'] });
    await expect(page.getByTestId('audit.table')).toBeVisible();
    await expect(page.getByTestId('audit.live')).toHaveCount(0);
  });
});

test.describe('tamper check accessibility', () => {
  for (const theme of ['light', 'dark'] as const) {
    test(`a range check and the "Verify range now" dialog have no violations in the ${theme} theme`, async ({
      page,
    }) => {
      const rangeRun = { ...chainRun('broken'), run_by: ADMIN_ID };
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 900 });
        await open(page, '/access/audit/chain', { permissions: VERIFIER }, { theme, rangeRun });
        await expect(page.getByTestId('chain.range.broken')).toBeVisible();
        expect(await violations(page)).toEqual([]);
        await page.getByTestId('chain.verify').click();
        await expect(page.getByRole('dialog', { name: 'Check a period now' })).toBeVisible();
        expect(await violations(page)).toEqual([]);
      }
    });
  }
});

test.describe('audit accessibility', () => {
  for (const path of ['/access/audit', record(ROW.approve), '/access/audit/chain']) {
    for (const theme of ['light', 'dark'] as const) {
      test(`${path} has no violations in the ${theme} theme`, async ({ page }) => {
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: 900 });
          await open(page, path, {}, { theme });
          expect(await violations(page)).toEqual([]);
        }
      });
    }
  }
});
