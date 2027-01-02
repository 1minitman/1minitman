import { expect, test, type Page } from '@playwright/test';
import { WIDTHS, violations } from './support/axe';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { answerLegalHolds } from './support/legal-holds';
import { answerDeletions } from './support/privacy-deletions';
import { CONSENT_MEMBER, answerPrivacyReads } from './support/privacy-reads';
import { answerRbac } from './support/rbac';
import { mockSystem } from './support/shell';

// A36 `/members/privacy`, the read tabs (P-1450, TRX-1225; [ADM A36]): Exports, Consents,
// Retention and Biometrics, read only, under `privacy.requests`. The consent member id stays out
// of the URL; Retention and Biometrics show counts and dates only.

const REQUESTS = ['privacy.requests'];
const EXPORTS = 'GET /admin/v1/privacy/exports';
const CONSENTS = 'GET /admin/v1/privacy/consents';

const open = async (page: Page, path: string, initial: Partial<Omit<FakeState, 'calls'>> = {}) => {
  await page.clock.install({ time: new Date('2026-12-31T12:00:00Z') });
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: REQUESTS, ...initial });
  answerRbac(console);
  answerLegalHolds(console);
  answerDeletions(console);
  answerPrivacyReads(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};

const queries = (console: Awaited<ReturnType<typeof open>>, path: string) =>
  console.state.calls.filter((call) => call.path === path).map((call) => call.query);

test.describe('A36 read tabs (P-1450)', () => {
  test('Exports: each state in words, size, error and request; pages on; the status filter is in the URL', async ({
    page,
  }) => {
    const console = await open(page, '/members/privacy');
    await expect(page.getByTestId('privacy.tab-exports')).toHaveAttribute('aria-selected', 'true');
    const table = page.getByTestId('exports.table');
    await expect(table.getByTestId('exports.status')).toHaveText(['Ready', 'Failed']);
    await expect(table.getByTestId('exports.size')).toHaveText('4.2 KB');
    await expect(table.getByTestId('exports.request')).toHaveText('PR-12');
    await expect(table.getByTestId('exports.error')).toHaveText('Build timed out');
    await page.getByRole('button', { name: /next/i }).click();
    await expect(table.getByTestId('exports.status')).toHaveText(['Held']);
    await page.getByTestId('exports.filter_status').selectOption('failed');
    await expect(page).toHaveURL(/tab=exports/);
    await expect(page).toHaveURL(/export_status=failed/);
    await expect(table.getByTestId('exports.status')).toHaveText(['Failed']);
    await console.settled();
    expect(queries(console, '/admin/v1/privacy/exports').at(-1)).toBe('limit=25&status=failed');
  });

  test('Consents: counts per kind, version and state; the kind filter; a member looked up, never in the URL', async ({
    page,
  }) => {
    const console = await open(page, '/members/privacy?tab=consents');
    const counts = page.getByTestId('consents.counts');
    await expect(counts.getByTestId('consents.members')).toHaveText(['120', '14', '88']);
    await page.getByTestId('consents.filter_kind').selectOption('biometric');
    await expect(page).toHaveURL(/consent_kind=biometric/);
    await expect(counts.getByTestId('consents.members')).toHaveText(['88']);
    await page.getByTestId('consents.member').fill('not-an-id');
    await page.getByTestId('consents.find').click();
    await expect(page.getByText('Enter a member id (a UUID).')).toBeVisible();
    await page.getByTestId('consents.member').fill(CONSENT_MEMBER);
    await page.getByTestId('consents.find').click();
    const view = page.getByTestId('consents.member_view');
    await expect(view).toContainText(CONSENT_MEMBER);
    await expect(view.getByTestId('consents.current')).toContainText('Withdrawn');
    await expect(view.getByTestId('consents.history')).toContainText('102.89.*.*');
    await expect(page).not.toHaveURL(new RegExp(CONSENT_MEMBER));
    await console.settled();
    expect(queries(console, '/admin/v1/privacy/consents').at(-1)).toContain(
      `user_id=${CONSENT_MEMBER}`,
    );
    expect(console.sent(CONSENTS).length).toBeGreaterThan(0);
  });

  test('Retention: the checks as Pass or Fail with their source; each rule with its jobs', async ({
    page,
  }) => {
    await open(page, '/members/privacy?tab=retention');
    const checks = page.getByTestId('retention.check');
    await expect(checks).toHaveCount(2);
    await expect(checks.nth(0)).toContainText('Pass');
    await expect(checks.nth(1)).toContainText('Fail');
    await expect(checks.nth(1)).toContainText('Rows found: 3');
    await expect(checks.nth(1)).toContainText('Our proposal (GAP-MOD16-57)');
    const rule = page.getByTestId('retention.rule');
    await expect(rule).toContainText('Chat media');
    await expect(rule.getByTestId('retention.job')).toContainText('media.expiry');
    await expect(rule.getByTestId('retention.job')).toContainText('Rows affected last run: 42');
    await expect(page.getByTestId('retention.no_runs')).toHaveCount(0);
  });

  test('Biometrics: counts only, and the NDPC registration not filed yet', async ({ page }) => {
    await open(page, '/members/privacy?tab=biometrics');
    await expect(page.getByTestId('biometrics.active')).toHaveText('310');
    await expect(page.getByTestId('biometrics.retained')).toHaveText('2');
    await expect(page.getByTestId('biometrics.withdrawals_done')).toHaveText('5');
    await expect(page.getByTestId('biometrics.awaiting_video')).toHaveText('1');
    await expect(page.getByTestId('biometrics.ndpc')).toContainText('not filed yet');
  });

  test('with privacy.legal_holds only, the read tabs are not shown and nothing is read', async ({
    page,
  }) => {
    const console = await open(page, '/members/privacy?tab=exports', {
      permissions: ['privacy.legal_holds'],
    });
    await expect(page.getByTestId('privacy.tab_no_access')).toContainText('privacy.requests');
    for (const tab of ['exports', 'consents', 'retention', 'biometrics']) {
      await expect(page.getByTestId(`privacy.tab-${tab}`)).toHaveCount(0);
    }
    await console.settled();
    expect(console.sent(EXPORTS)).toEqual([]);
  });

  for (const theme of ['light', 'dark'] as const) {
    test(`no axe violations on the four tabs at every width (${theme})`, async ({ page }) => {
      await page.addInitScript((value) => localStorage.setItem('mm-theme', value), theme);
      await open(page, '/members/privacy');
      for (const tab of ['exports', 'consents', 'retention', 'biometrics']) {
        await page.getByTestId(`privacy.tab-${tab}`).click();
        await expect(page.getByRole('heading', { level: 2 })).toBeVisible();
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: 900 });
          expect(await violations(page)).toEqual([]);
        }
      }
    });
  }
});
