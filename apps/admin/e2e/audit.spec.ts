import { expect, test, type Page } from '@playwright/test';
import { answerApprovals } from './support/approvals';
import { ROW, answerAudit, auditQueries, chainRun } from './support/audit';
import { WIDTHS, violations } from './support/axe';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { answerRbac } from './support/rbac';
import { mockSystem } from './support/shell';

// Admin spec A07, the reads (MOD-01-ADM-05a): the audit log, one row and the tamper check.
// `/admin/v1` is answered by `support/console-api.ts` with the made-up rows of
// `support/audit.ts`. Times are read in Lagos (UTC+1), the admin's own zone here.
test.use({ timezoneId: 'Africa/Lagos' });

const READER = ['audit.read', 'admins.read', 'roles.read'];

const open = async (
  page: Page,
  path: string,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  options: { theme?: 'light' | 'dark' } & Parameters<typeof answerAudit>[1] = {},
) => {
  const { theme, ...audit } = options;
  await page.addInitScript((value) => {
    if (value) localStorage.setItem('mm-theme', value);
  }, theme);
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: READER, ...initial });
  answerRbac(console);
  answerApprovals(console);
  answerAudit(console, audit);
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

  test('the audit log links to it', async ({ page }) => {
    await open(page, '/access/audit');
    await page.getByTestId('audit.chain-link').click();
    await expect(page).toHaveURL(/\/access\/audit\/chain$/);
  });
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
