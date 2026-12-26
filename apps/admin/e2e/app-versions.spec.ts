import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import { GOOD_CODE, fakeConsoleApi, problem, type FakeState } from './support/console-api';
import { answerAdmins, answerVersions, remoteEtag, remoteKeys, STORE_IOS } from './support/config';
import { fontsReady } from './support/fonts';
import { mockSystem } from './support/shell';

// Admin spec A31 `/platform/app-versions` (MOD-02-ADM-01b), board A31d: each platform's rule in
// force, what members see under it, every rule saved, and a new rule (a new row, saved at once,
// behind "Confirm it's you"). The fake answers as the API does (`support/config.ts`).
const ALL = ['config.app_versions', 'config.remote', 'admins.read'];
const REASON = 'Raise the minimum after the 1.2.1 fix.';

const open = async (page: Page, initial: Partial<Omit<FakeState, 'calls'>> = {}) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: ALL, ...initial });
  answerVersions(console);
  answerAdmins(console);
  await page.goto('/platform/app-versions');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};
const dialog = (page: Page) => page.getByTestId('versions.dialog');

test.describe('app versions (A31d)', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('shows each platform rule in force and what members see under it', async ({ page }) => {
    await open(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('App versions');
    const ios = page.getByTestId('versions.card-ios');
    await expect(ios).toContainText('Minimum supported1.2.0');
    await expect(ios).toContainText('Latest1.3.0');
    await expect(ios).toContainText(STORE_IOS);
    const see = page.getByTestId('versions.see-ios');
    await expect(see.locator('tbody tr')).toHaveCount(3);
    await expect(see.locator('tbody tr').nth(0)).toContainText('Below 1.2.0Required update');
    // GAP-MOD02-51: the snooze length from app.recommended_update_snooze_days.
    await expect(see.locator('tbody tr').nth(1)).toContainText('Can snooze for 3 days.');
    await expect(see.locator('tbody tr').nth(2)).toContainText('1.3.0 and laterUp to date');
    await expect(page.getByTestId('versions.card-android')).toContainText('1.2.0');
    // GAP-MOD02-50: no device chart.
    await expect(page.getByText(/Active .* devices by version/)).toHaveCount(0);
  });

  test('P-1015: a snooze-length read refused with reauth_required says so; once confirmed, the length shows', async ({
    page,
  }) => {
    await mockSystem(page);
    const console = await fakeConsoleApi(page, { permissions: ALL });
    answerVersions(console);
    answerAdmins(console);
    // Only the remote-config read is refused, until a step-up is posted.
    console.answer('GET /admin/v1/config/remote/{key}', (_body, state, path) => {
      if (!state.calls.some((call) => call.path === '/admin/v1/auth/step-up')) {
        return problem(403, 'reauth_required', { permission: 'config.remote' });
      }
      const found = remoteKeys().find((item) => path.endsWith(`/${item.key}`));
      return found
        ? { status: 200, json: found, headers: { etag: remoteEtag(found.key) } }
        : problem(404, 'not_found');
    });
    await page.goto('/platform/app-versions');
    const see = page.getByTestId('versions.see-ios');
    // The rules load; the length is not left out without a word: the page asks for a fresh check.
    await expect(see.locator('tbody tr')).toHaveCount(3);
    const gate = page.getByTestId('step_up.gate');
    await expect(gate).toHaveCount(1);
    await gate.getByTestId('step_up.gate_confirm').click();
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();
    await expect(gate).toHaveCount(0);
    await expect(see.locator('tbody tr').nth(1)).toContainText('Can snooze for 3 days.');
  });

  test('without config.remote the snooze length is left out', async ({ page }) => {
    await open(page, { permissions: ['config.app_versions'] });
    await expect(page.getByTestId('versions.see-ios')).toContainText('Can put the update off.');
  });

  test('lists every rule newest first, with who saved it', async ({ page }) => {
    await open(page);
    const rows = page.getByTestId('versions.history').locator('tbody tr');
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(2)).toContainText('1.1.0');
    await expect(rows.first()).toContainText('Femi Admin');
  });

  test('a new rule starts from the rule in force, shows its impact, and saves after the check', async ({
    page,
  }) => {
    const console = await open(page);
    console.state.recentlyVerified = false;
    await page.getByTestId('versions.new').click();
    // GAP-MOD02-52, 53: the store link and the optional fields, filled from the rule in force.
    await expect(dialog(page).getByLabel('Store link')).toHaveValue(STORE_IOS);
    await expect(dialog(page).getByLabel('Download size (MB)')).toHaveValue('48.5');
    await expect(dialog(page).getByLabel('Minimum OS version')).toHaveValue('16.0');
    await dialog(page).getByLabel('Minimum supported').fill('1.2.1');
    await dialog(page).getByLabel('Latest', { exact: true }).fill('1.3.1');
    await expect(page.getByTestId('versions.impact')).toHaveText(
      '2,170 of 15,150 active iOS devices (14.3%) are below 1.2.1. They will see Required update and can’t use the app until they update.',
    );
    await dialog(page).getByLabel('Reason').fill(REASON);
    await dialog(page).getByRole('button', { name: 'Save rule' }).click();
    await expect(page.getByTestId('step-up')).toContainText('save an app-version rule');
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();
    await expect(page.getByText(/iOS rule saved · minimum 1\.2\.1 from .* · logged/)).toBeVisible();
    await expect(dialog(page)).toHaveCount(0);
    const sent = console.sent('POST /admin/v1/config/app-versions');
    expect(sent.at(-1)).toEqual({
      platform: 'ios',
      min_supported: '1.2.1',
      latest: '1.3.1',
      store_url: STORE_IOS,
      release_notes_key: 'release.1_3_0',
      runtime_version: '1.3.0',
      download_mb: 48.5,
      min_os_version: '16.0',
      reason: REASON,
    });
  });

  test('switching platform fills the form from that platform rule', async ({ page }) => {
    await open(page);
    await page.getByTestId('versions.new').click();
    await page.getByTestId('versions.platform').getByRole('button', { name: 'Android' }).click();
    await expect(dialog(page).getByLabel('Store link')).toHaveValue(/play\.example\.com/);
    await expect(dialog(page).getByLabel('Minimum OS version')).toHaveValue('10');
  });

  test('refuses a latest below the minimum and a missing store link, before any request', async ({
    page,
  }) => {
    const console = await open(page);
    await page.getByTestId('versions.new').click();
    await dialog(page).getByLabel('Minimum supported').fill('1.2.1');
    await dialog(page).getByLabel('Latest', { exact: true }).fill('1.2.0');
    await expect(dialog(page)).toContainText(
      'Latest must be the same as or later than the minimum (1.2.1).',
    );
    await dialog(page).getByLabel('Store link').fill('');
    await dialog(page).getByLabel('Reason').fill(REASON);
    await dialog(page).getByRole('button', { name: 'Save rule' }).click();
    const summary = page.getByTestId('rbac.error-summary');
    await expect(summary).toContainText('Latest must be the same as or later than the minimum.');
    await expect(summary).toContainText('Enter the store link, starting with https://.');
    await expect(page.getByTestId('versions.save-why')).toHaveText(
      'Fix the errors above, then save.',
    );
    expect(console.sent('POST /admin/v1/config/app-versions')).toEqual([]);
    // A pair in the wrong order is not previewed: no impact line for it.
    await expect(page.getByTestId('versions.impact')).toHaveText('');
  });

  test('P-1021: X8 (c) a field the API refuses is said under it, and the dialog keeps the form', async ({
    page,
  }) => {
    const console = await open(page);
    console.answer('POST /admin/v1/config/app-versions', () =>
      problem(422, 'validation', {
        errors: [{ path: 'store_url', code: 'not_allowed', message: 'English' }],
      }),
    );
    await page.getByTestId('versions.new').click();
    await dialog(page).getByLabel('Store link').fill('https://store.example.com/other');
    await dialog(page).getByLabel('Reason').fill(REASON);
    await dialog(page).getByRole('button', { name: 'Save rule' }).click();
    await expect(dialog(page).getByLabel('Store link')).toHaveAccessibleDescription(
      /That choice for Store link isn.t available\. Pick another\./,
    );
    await expect(page.getByTestId('rbac.error-summary')).toContainText('Store link');
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page).getByLabel('Store link')).toHaveValue(
      'https://store.example.com/other',
    );
    await expect(dialog(page).getByLabel('Reason')).toHaveValue(REASON);
  });

  test('has no axe violations in light and dark, page and dialog', async ({ page }) => {
    await open(page);
    expect(await violations(page)).toEqual([]);
    await page.getByTestId('versions.new').click();
    await expect(dialog(page)).toBeVisible();
    expect(await violations(page)).toEqual([]);
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    expect(await violations(page)).toEqual([]);
  });
});

test.describe('app versions on a smaller screen', () => {
  test.use({ viewport: { width: 800, height: 900 } });

  test('shows the rules and says adding one needs a wider screen', async ({ page }) => {
    await open(page);
    await expect(page.getByTestId('versions.card-ios')).toBeVisible();
    await expect(page.getByTestId('versions.new')).toHaveCount(0);
    await expect(
      page.getByText('Adding a rule needs a screen at least 1024 px wide.'),
    ).toBeVisible();
  });
});
