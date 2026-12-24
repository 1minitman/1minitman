import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { DOWNLOAD, OFFER, RANGE, answerRevenueReports } from './support/revenue-reports';
import { mockSystem } from './support/shell';

// Admin spec A23 "Revenue reports" (MOD-10-ADM-04, P-0889; TRX-664) and A22's flag-off state.
// The report reads the daily revenue rows for the range in the URL and the same length before;
// tiles compare the two and link to A19's transactions; charts show as tables and say what they
// show; filters and sandbox live in the URL. What the API cannot answer yet (MRR, churn, LTV,
// cohorts, disputes: GAP-MOD10-114) has no tab. Exports: the revenue export (aggregates, queued
// at once) and the ledger export (sent for approval). Offers are off and read-only.

const FINANCE = [
  'analytics.read',
  'analytics.export',
  'billing.read',
  'billing.export',
  'offers.read',
];
const ANALYST = ['analytics.read'];
const range = `from=${RANGE.from}&to=${RANGE.to}`;

const open = async (
  page: Page,
  path: string,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  fake: Parameters<typeof answerRevenueReports>[1] = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: FINANCE, ...initial });
  const made = answerRevenueReports(console, fake);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return { console, ...made };
};

const tile = (page: Page, name: string) => page.getByTestId(`reports.tile_${name}`);

test.describe('A23 revenue reports (P-0889)', () => {
  test('summary: the tiles against the period before, linked to the transactions', async ({
    page,
  }) => {
    const { console } = await open(page, `/revenue/reports?${range}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Revenue reports');
    await expect(tile(page, 'gross')).toContainText('$25.50');
    // 2,550 against 2,000 the ten days before.
    await expect(tile(page, 'gross')).toContainText('+28%');
    await expect(tile(page, 'gross')).toContainText('vs the previous 10 days');
    await expect(tile(page, 'refunds')).toContainText('$9.75');
    // Nothing refunded before: no comparison.
    await expect(tile(page, 'refunds')).not.toContainText('%');
    await expect(tile(page, 'net')).toContainText('$15.75');
    await expect(tile(page, 'paid')).toContainText('5');
    await expect(tile(page, 'black_badge')).toContainText('$1.00');
    await expect(tile(page, 'black_badge')).toContainText('+100%');
    await expect(page.getByTestId('reports.net_note')).toHaveText(
      'Net is gross less refunds and chargebacks. Store and provider fees are not taken off: they are not in this data.',
    );
    await expect(tile(page, 'gross').getByRole('link')).toHaveAttribute(
      'href',
      '/revenue/transactions?status=succeeded&environment=production',
    );
    await expect(page.getByTestId('reports.gross_chart-summary')).toHaveText(
      'Gross: $25.50 from 1 Dec 2026 to 10 Dec 2026. The highest was $12.25, on 3 Dec 2026.',
    );
    await expect(page.getByTestId('reports.provider_chart-summary')).toHaveText(
      'By provider: Flutterwave (web) is largest at $19.50 gross, of 3.',
    );
    // The range and the one before, production only.
    const reads = console.state.calls
      .filter((call) => call.path === '/admin/v1/reports/revenue')
      .map((call) => call.query);
    expect(reads).toContain(`from=${RANGE.from}&to=${RANGE.to}`);
    expect(reads).toContain('from=2026-11-21&to=2026-11-30');
    expect(await violations(page)).toEqual([]);
  });

  test('only the views the API can answer: no MRR, churn, LTV or cohorts tab (GAP-MOD10-114)', async ({
    page,
  }) => {
    await open(page, `/revenue/reports?${range}`);
    await expect(page.getByTestId('reports.tabs').getByRole('link')).toHaveText([
      'Summary',
      'Plans',
      'Black Badge',
      'Refunds and chargebacks',
      'Payouts and fees',
    ]);
  });

  test('filters live in the URL and narrow every figure', async ({ page }) => {
    await open(page, `/revenue/reports?${range}`);
    await page.getByTestId('reports.provider').selectOption('app_store');
    await expect(page).toHaveURL(/provider=app_store/);
    await expect(tile(page, 'gross')).toContainText('$5.00');
    await page.getByTestId('reports.provider').selectOption('');
    await page.getByTestId('reports.plan').selectOption('black_badge');
    await expect(page).toHaveURL(/plan=black_badge/);
    await expect(tile(page, 'gross')).toContainText('$1.00');
    await page.getByTestId('reports.plan').selectOption('');
    await expect(page.getByTestId('reports.country').locator('option')).toHaveText([
      'Any',
      'GH',
      'NG',
      'Unknown',
    ]);
    await page.getByTestId('reports.country').selectOption('NG');
    await expect(tile(page, 'gross')).toContainText('$19.50');
    await page.getByTestId('reports.reset').click();
    await expect(page).not.toHaveURL(/country=/);
  });

  test('sandbox is left out unless asked for, and then said', async ({ page }) => {
    const { console } = await open(page, `/revenue/reports?${range}`);
    await expect(page.getByTestId('reports.sandbox_notice')).toHaveCount(0);
    await page.getByTestId('reports.sandbox').check();
    await expect(page).toHaveURL(/sandbox=true/);
    await expect(page.getByTestId('reports.sandbox_notice')).toHaveText(
      'Sandbox payments are included. They are tests, not revenue.',
    );
    await expect(tile(page, 'gross')).toContainText('$35.25');
    expect(
      console.state.calls.some(
        (call) =>
          call.path === '/admin/v1/reports/revenue' && call.query.includes('include_sandbox=true'),
      ),
    ).toBe(true);
  });

  test('plans, Black Badge and refunds; a chart shows as a table', async ({ page }) => {
    await open(page, `/revenue/reports?${range}&tab=plans`);
    await expect(page.getByTestId('reports.plan_chart-summary')).toHaveText(
      'By plan: Gold is largest at $19.50 gross, of 3.',
    );
    await page
      .getByTestId('reports.plan_chart')
      .getByRole('button', { name: 'Show as table' })
      .click();
    await expect(page.getByTestId('reports.plan_chart').getByRole('table')).toContainText(
      'Premium',
    );

    await page.getByTestId('reports.tabs').getByRole('link', { name: 'Black Badge' }).click();
    await expect(page).toHaveURL(/tab=black_badge/);
    await expect(page.getByTestId('reports.black_badge_total')).toHaveText(
      'Black Badge: 1 paid, $1.00 gross, $0.00 refunded or charged back.',
    );

    await page
      .getByTestId('reports.tabs')
      .getByRole('link', { name: 'Refunds and chargebacks' })
      .click();
    await expect(page.getByTestId('reports.refunds_chart-summary')).toHaveText(
      'Refunds and chargebacks: $9.75 from 1 Dec 2026 to 10 Dec 2026. The highest was $9.75, on 3 Dec 2026.',
    );
    expect(await violations(page)).toEqual([]);
  });

  test('by week: the buckets start on Monday', async ({ page }) => {
    await open(page, `/revenue/reports?${range}&interval=week`);
    await page
      .getByTestId('reports.gross_chart')
      .getByRole('button', { name: 'Show as table' })
      .click();
    await expect(page.getByTestId('reports.gross_chart').getByRole('rowheader')).toHaveText([
      '30 Nov 2026',
      '7 Dec 2026',
    ]);
  });

  test('payouts and fees: not connected until imported; no tab without billing.read', async ({
    page,
  }) => {
    await open(page, `/revenue/reports?${range}&tab=payouts`);
    await expect(page.getByTestId('reports.payouts_not_connected')).toContainText(
      'Fee and payout data not connected.',
    );
  });

  test('an analyst: the report, no payouts tab, no exports link', async ({ page }) => {
    await open(page, `/revenue/reports?${range}&tab=payouts`, { permissions: ANALYST });
    // The tab is not theirs, so the summary shows.
    await expect(tile(page, 'gross')).toContainText('$25.50');
    await expect(page.getByTestId('reports.tabs').getByRole('link')).toHaveCount(4);
    await expect(page.getByTestId('reports.exports_link')).toHaveCount(0);
  });
});

test.describe('A23 exports (P-0889)', () => {
  test('the revenue export: a range and a reason, then Download', async ({ page }) => {
    const { console } = await open(page, '/revenue/reports/exports');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Revenue exports');
    const section = page.getByTestId('exports.revenue');
    await section.getByTestId('exports.revenue.from').fill(RANGE.from);
    await section.getByTestId('exports.revenue.to').fill(RANGE.to);
    await section.getByTestId('exports.revenue.start').click();
    await expect(section).toContainText('Say why you need the export.');
    expect(console.sent('POST /admin/v1/reports/revenue/exports')).toEqual([]);

    await section.getByTestId('exports.revenue.reason').fill('Month-end close for December');
    await section.getByTestId('exports.revenue.start').click();
    await expect(section.getByTestId('exports.revenue-download')).toBeVisible();
    expect(console.sent('POST /admin/v1/reports/revenue/exports')).toEqual([
      {
        from: RANGE.from,
        to: RANGE.to,
        include_sandbox: false,
        format: 'csv',
        reason: 'Month-end close for December',
      },
    ]);
    expect(console.keys('POST /admin/v1/reports/revenue/exports')[0]).toBeTruthy();
    await expect(page.getByTestId('exports.revenue_mine')).toBeVisible();
    await section.getByTestId('exports.revenue-download').click();
    // The download's own path, compared exactly (no pattern built from text).
    await expect(page).toHaveURL((url) => url.pathname === DOWNLOAD);
  });

  test('a backwards range is refused before sending', async ({ page }) => {
    const { console } = await open(page, '/revenue/reports/exports');
    const section = page.getByTestId('exports.revenue');
    await section.getByTestId('exports.revenue.from').fill('2026-12-10');
    await section.getByTestId('exports.revenue.to').fill('2026-12-01');
    await section.getByTestId('exports.revenue.reason').fill('Month-end close for December');
    await section.getByTestId('exports.revenue.start').click();
    await expect(section).toContainText('The first day must come before the last.');
    expect(console.sent('POST /admin/v1/reports/revenue/exports')).toEqual([]);
  });

  test('the ledger export is sent for approval, with its kind', async ({ page }) => {
    const { console } = await open(page, '/revenue/reports/exports');
    const section = page.getByTestId('exports.ledger');
    await expect(section).toContainText(
      'A second admin who can export the ledger must approve it.',
    );
    await section.getByTestId('exports.ledger.kind').selectOption('invoices');
    await section.getByTestId('exports.ledger.from').fill(RANGE.from);
    await section.getByTestId('exports.ledger.to').fill(RANGE.to);
    await section.getByTestId('exports.ledger.reason').fill('Auditor asked for December invoices');
    await section.getByTestId('exports.ledger.send').click();
    await expect(section.getByTestId('rbac.sent')).toBeVisible();
    expect(console.sent('POST /admin/v1/billing/exports')).toEqual([
      {
        kind: 'invoices',
        from: RANGE.from,
        to: RANGE.to,
        format: 'csv',
        reason: 'Auditor asked for December invoices',
      },
    ]);
    expect(await violations(page)).toEqual([]);
  });

  test('only the exports an admin holds', async ({ page }) => {
    await open(page, '/revenue/reports/exports', {
      permissions: ['analytics.read', 'analytics.export'],
    });
    await expect(page.getByTestId('exports.revenue')).toBeVisible();
    await expect(page.getByTestId('exports.ledger')).toHaveCount(0);
  });
});

test.describe('A22 offers, off (P-0889)', () => {
  test('read-only under the banner, with no control', async ({ page }) => {
    await open(page, '/revenue/offers');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Offers');
    await expect(page.getByTestId('offers.banner')).toHaveText(
      'Offers are off (offers.enabled = false). Nothing here reaches members or the website.',
    );
    await expect(page.getByTestId('offers.table')).toContainText(OFFER.slug);
    await expect(page.getByRole('main').getByRole('button')).toHaveCount(0);
    expect(await violations(page)).toEqual([]);
  });
});
