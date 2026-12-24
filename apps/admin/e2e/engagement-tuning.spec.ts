import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import { fakeConsoleApi, type FakeState } from './support/console-api';
import { answerAdmins, remoteEtag } from './support/config';
import { fontsReady } from './support/fonts';
import { mockSystem } from './support/shell';
import { TUNING_ACCEPTED, answerTuning } from './support/tuning';

// Admin spec A24 `/engagement/tuning` (MOD-07-ADM-01, P-0892; coordinator, 24 Dec 2026): every
// remote-config key in A24's groups, then Other; value and unit, type, read by apps, source, last
// change and version; the deferred Gold carrier key greyed; A31's editor beside the list (a value
// outside the key's range refused before sending, a change sent for approval with If-Match); the
// daily caps' impact line.

const ALL = ['config.remote', 'admins.read', 'approvals.read'];

const open = async (
  page: Page,
  path = '/engagement/tuning',
  initial: Partial<Omit<FakeState, 'calls'>> = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: ALL, ...initial });
  answerTuning(console);
  answerAdmins(console);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return console;
};
const group = (page: Page, id: string) => page.getByTestId(`tuning.group_${id}`);
const row = (page: Page, id: string, key: string) =>
  group(page, id).getByRole('row').filter({ hasText: key });
const editor = (page: Page) => page.getByTestId('remote.editor');
const REASON = 'More specs for new members in small cities.';

test.describe('matching tuning (A24, P-0892)', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("every key once, in A24's groups and order, then Other", async ({ page }) => {
    await open(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Matching tuning');
    await expect(page.getByRole('heading', { level: 2 })).toHaveText([
      'Discovery',
      '1-Minute Intro',
      'Presence and profile',
      'Gold',
      'Billing timers',
      'Auth',
      'Other',
    ]);
    await expect(group(page, 'presence')).toContainText('nickname.hold_days');
    await expect(group(page, 'billing')).toContainText('export.link_valid_days');
    await expect(group(page, 'auth')).toContainText('otp.ttl_minutes');
    await expect(group(page, 'other')).toContainText('admin.session_idle_minutes');
    await expect(page.getByTestId('tuning.auth_limits')).toContainText(
      'are rate-limit policies, not settings here.',
    );
    await expect(page.getByTestId('tuning.open')).toHaveCount(8);
    await expect(
      page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Matching tuning' }),
    ).toHaveAttribute('aria-current', 'page');
  });

  test('a key with its unit in words, who reads it, source, last change and version', async ({
    page,
  }) => {
    await open(page);
    const cap = row(page, 'discovery', 'discovery.daily_cap.basic');
    await expect(cap.getByTestId('tuning.value')).toHaveText('25 specs a day');
    await expect(cap.getByTestId('tuning.public')).toHaveText('Yes, sent by GET /config');
    await expect(cap).toContainText('OD-03');
    await expect(cap.getByTestId('tuning.changed')).toContainText('Femi Admin');
    await expect(cap.getByTestId('tuning.version')).toHaveText('3');
    const other = row(page, 'other', 'admin.session_idle_minutes');
    await expect(other.getByTestId('tuning.public')).toHaveText('No, server only');
    await expect(other.getByTestId('tuning.changed')).toContainText('Seed');
    await expect(
      row(page, 'gold', 'gold.carrier_recheck_days').getByTestId('tuning.inactive'),
    ).toHaveText('Carrier check deferred until after launch (OD-06)');
  });

  test("A31's editor: a value past the database's limit is refused; a change goes for approval", async ({
    page,
  }) => {
    const console = await open(page);
    await row(page, 'intro', 'intro.voice_max_seconds').getByTestId('tuning.open').click();
    await expect(page).toHaveURL(
      (url) => url.searchParams.get('key') === 'intro.voice_max_seconds',
    );
    await expect(editor(page)).toContainText('From 5 to 20. In seconds.');
    await editor(page).getByLabel('Value (JSON)').fill('21');
    await editor(page).getByLabel('Reason').fill(REASON);
    await editor(page).getByRole('button', { name: 'Send for approval' }).click();
    await expect(page.getByTestId('rbac.error-summary')).toContainText(
      'Enter a value inside the range shown.',
    );
    expect(console.sent('PUT /admin/v1/config/remote/{key}')).toEqual([]);
    await editor(page).getByLabel('Value (JSON)').fill('15');
    await editor(page).getByRole('button', { name: 'Send for approval' }).click();
    await expect(page.getByTestId('rbac.sent')).toContainText(TUNING_ACCEPTED.slice(-4));
    expect(console.sent('PUT /admin/v1/config/remote/{key}')).toEqual([
      { value: 15, reason: REASON },
    ]);
    const put = console.state.calls.filter((call) => call.method === 'PUT');
    expect(put.map((call) => call.ifMatch)).toEqual([remoteEtag('intro.voice_max_seconds')]);
    await page.getByTestId('remote.cancel').click();
    await expect(page).toHaveURL(
      (url) => url.pathname === '/engagement/tuning' && url.search === '',
    );
  });

  test('the daily caps say what members see', async ({ page }) => {
    await open(page, '/engagement/tuning?key=discovery.daily_cap.basic');
    await expect(page.getByTestId('tuning.impact')).toHaveText(
      'Free members without the Black Badge see 25 specs a day. Premium and Gold have no daily limit.',
    );
    await page.goto('/engagement/tuning?key=discovery.daily_cap.verified_free');
    await expect(page.getByTestId('tuning.impact')).toContainText(
      'with the Black Badge see 50 specs',
    );
    await page.goto('/engagement/tuning?key=otp.ttl_minutes');
    await expect(editor(page)).toBeVisible();
    await expect(page.getByTestId('tuning.impact')).toHaveCount(0);
  });

  test('the Auth limits note links to Rate limits only for security.rate_limits', async ({
    page,
  }) => {
    await open(page);
    const note = page.getByTestId('tuning.auth_limits');
    await expect(note).toContainText('are rate-limit policies, not settings here.');
    await expect(note.getByRole('link')).toHaveCount(0);
    await open(page, '/engagement/tuning', { permissions: [...ALL, 'security.rate_limits'] });
    await expect(note.getByRole('link', { name: 'Open Rate limits' })).toHaveAttribute(
      'href',
      '/platform/rate-limits',
    );
  });

  test('reading only below 1024 px; no accessibility violations', async ({ page }) => {
    await open(page);
    expect(await violations(page)).toEqual([]);
    await page.setViewportSize({ width: 768, height: 900 });
    await expect(
      page.getByText('Use a screen at least 1024 pixels wide to change one.'),
    ).toBeVisible();
    await expect(page.getByTestId('tuning.open')).toHaveCount(0);
  });
});
