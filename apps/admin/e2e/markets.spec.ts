import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import { GOOD_CODE, fakeConsoleApi, type FakeState } from './support/console-api';
import { answerAdmins } from './support/config';
import { fontsReady } from './support/fonts';
import { CITY_ACCEPTED, CITY_REQUEST_ID, answerMarkets, cityEtag } from './support/network';
import { mockSystem } from './support/shell';

// Admin spec A31 `/platform/markets` (MOD-02-ADM-02a), board A31g. The one change is a city's
// market status (GAP-MOD02-69): a request (202), sent with the city's `ETag` and behind "Confirm
// it's you". Opening a city needs the legal review ticked (GAP-MOD02-70) and warns when the
// country's emergency number is not verified (rule 23, GAP-MOD02-72). The fake answers as the API
// does (`support/network.ts`).
const ALL = ['config.markets', 'admins.read', 'approvals.read', 'i18n.manage'];
const REASON = 'Legal review done; diaspora returners.';

const open = async (
  page: Page,
  path = '/platform/markets',
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  options: Parameters<typeof answerMarkets>[1] = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: ALL, ...initial });
  answerMarkets(console, options);
  answerAdmins(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};
const dialog = (page: Page) => page.getByTestId('markets.dialog');
const change = async (page: Page, city: string) => {
  await page.getByRole('button', { name: `Change status of ${city}` }).click();
  await expect(dialog(page).getByLabel('Reason')).toBeVisible();
};

test.describe('markets (A31g)', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('countries by name, with who verified each emergency number (GAP-MOD02-67, -68)', async ({
    page,
  }) => {
    await open(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Markets');
    const table = page.getByTestId('markets.countries');
    await expect(table).toContainText('3 countries · 1 launch markets');
    await expect(table).toContainText('Nigeria');
    await expect(table).toContainText('Ghana');
    await expect(table).toContainText('Launch market');
    await expect(table).toContainText('Verified by Kemi Admin');
    await expect(table).toContainText('Not verified');
    await expect(table).toContainText('None yet');
  });

  test('without i18n.manage, countries show their ISO codes', async ({ page }) => {
    await open(page, '/platform/markets', { permissions: ['config.markets'] });
    const table = page.getByTestId('markets.countries');
    await expect(table).toContainText('NG');
    await expect(table).not.toContainText('Nigeria');
  });

  test('cities, with the change waiting', async ({ page }) => {
    await open(page, '/platform/markets?tab=cities');
    const table = page.getByTestId('markets.cities');
    await expect(table).toContainText('3 cities');
    await expect(table).toContainText('Testville');
    await expect(table).toContainText('Beta · invite only');
    await expect(table).toContainText('5.6037, −0.1870');
    await expect(table).toContainText('live requested');
    const waiting = page.getByTestId('markets.pending');
    await expect(waiting).toContainText('Northgate to live');
    await expect(waiting).toContainText(`…${CITY_REQUEST_ID.slice(-4)}`);
  });

  test('opening a city where the number is unverified warns and needs the legal review', async ({
    page,
  }) => {
    const console = await open(page, '/platform/markets?tab=cities');
    await change(page, 'Westport');
    await expect(dialog(page)).toContainText('Move Westport to beta?');
    await expect(dialog(page)).toContainText('Today Westport is Waitlist.');
    await expect(page.getByTestId('markets.rule23')).toContainText(
      'Ghana has no verified emergency number.',
    );
    await dialog(page).getByLabel('Reason').fill(REASON);
    await dialog(page).getByRole('button', { name: 'Send for approval' }).click();
    await expect(dialog(page)).toContainText('Confirm the legal review first');
    expect(console.state.calls.filter((call) => call.method === 'PATCH')).toHaveLength(0);
    await dialog(page).getByLabel('The legal review for Ghana is done').check();
    await dialog(page).getByRole('button', { name: 'Send for approval' }).click();
    await expect(page.getByTestId('rbac.sent')).toContainText(`…${CITY_ACCEPTED.slice(-4)}`);
    // The API's own warning (GAP-MOD02-72) is shown once the request is sent.
    await expect(page.getByTestId('markets.warning')).toContainText(
      'GH has no verified emergency number.',
    );
    const sent = console.state.calls.filter((call) => call.method === 'PATCH');
    expect(sent.map((call) => call.ifMatch)).toEqual([cityEtag(102)]);
    expect(sent[0]?.body).toEqual({ market_status: 'beta', reason: REASON });
  });

  test('moving to the waitlist needs no legal review and gives no warning', async ({ page }) => {
    const console = await open(page, '/platform/markets?tab=cities');
    await change(page, 'Testville');
    await dialog(page).getByRole('button', { name: 'Waitlist' }).click();
    await expect(dialog(page)).toContainText('People in Testville could only join the waitlist.');
    await expect(page.getByTestId('markets.rule23')).toHaveCount(0);
    await expect(page.getByTestId('markets.legal')).toHaveCount(0);
    await dialog(page).getByLabel('Reason').fill(REASON);
    await dialog(page).getByRole('button', { name: 'Send for approval' }).click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    await expect(page.getByTestId('markets.warning')).toHaveCount(0);
    const sent = console.state.calls.filter((call) => call.method === 'PATCH');
    expect(sent[0]?.body).toEqual({ market_status: 'waitlist', reason: REASON });
  });

  test('asks "Confirm it\'s you", then sends the same request again', async ({ page }) => {
    const console = await open(page, '/platform/markets?tab=cities');
    await change(page, 'Testville');
    console.state.recentlyVerified = false;
    await dialog(page).getByRole('button', { name: 'Waitlist' }).click();
    await dialog(page).getByLabel('Reason').fill(REASON);
    await dialog(page).getByRole('button', { name: 'Send for approval' }).click();
    await expect(page.getByTestId('step-up')).toContainText("change a city's market status");
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();
    await expect(page.getByTestId('rbac.sent')).toBeVisible();
    const tries = console.state.calls.filter((call) => call.method === 'PATCH');
    expect(tries).toHaveLength(2);
    expect(new Set(tries.map((call) => call.idempotencyKey)).size).toBe(1);
  });

  test('languages, most used first, read-only (GAP-MOD02-73)', async ({ page }) => {
    await open(page, '/platform/markets?tab=languages');
    const table = page.getByTestId('markets.languages');
    await expect(table).toContainText('3 languages · 2 can be app languages');
    await expect(table.getByRole('row').nth(1)).toContainText('English');
    await expect(table.getByRole('row').nth(2)).toContainText('Naijá');
    await expect(table).toContainText('Pidgin');
    await expect(table.getByRole('button')).toHaveCount(0);
  });

  test('has no axe violations in light and dark, every tab and the dialog', async ({ page }) => {
    await open(page);
    expect(await violations(page)).toEqual([]);
    await page.getByRole('button', { name: 'Cities' }).click();
    await expect(page.getByTestId('markets.cities')).toBeVisible();
    expect(await violations(page)).toEqual([]);
    await change(page, 'Westport');
    expect(await violations(page)).toEqual([]);
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    expect(await violations(page)).toEqual([]);
    await page.goto('/platform/markets?tab=languages');
    await expect(page.getByTestId('markets.languages')).toBeVisible();
    expect(await violations(page)).toEqual([]);
  });
});

test.describe('markets on a smaller screen', () => {
  test.use({ viewport: { width: 800, height: 900 } });

  test('lists the cities read-only and says changing needs a larger screen', async ({ page }) => {
    await open(page, '/platform/markets?tab=cities');
    await expect(page.getByTestId('markets.cities')).toBeVisible();
    await expect(page.getByTestId('markets.change')).toHaveCount(0);
    await expect(page.getByText("Changing a city's status needs a larger screen.")).toBeVisible();
  });
});
