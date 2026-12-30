import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import { GOOD_CODE, fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { mockSystem } from './support/shell';
import {
  answerTranslations,
  translationRows,
  type TranslationsOptions,
} from './support/translations';

// Admin spec A25 `/comms/translations` (MOD-02-ADM-04a), board A25d: every key with its English,
// Pidgin and French side by side, read locale by locale through every page (GAP-MOD02-124),
// filtered and searched in the console, and "Publish N changes" publishing each locale with
// something reviewed under one reason (GAP-MOD02-128). The fake answers as the API does
// (`support/translations.ts`).
const REASON = 'Native-speaker review done for pcm and fr.';

const open = async (
  page: Page,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  options: TranslationsOptions = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: ['i18n.manage'], ...initial });
  answerTranslations(console, options);
  await page.goto('/comms/translations');
  await expect(page.getByRole('heading', { level: 1, name: 'Translations' })).toBeVisible();
  await fontsReady(page);
  return { console };
};
const table = (page: Page) => page.getByTestId('translations.table');
const rowOf = (page: Page, key: string) => table(page).getByRole('row').filter({ hasText: key });
const caption = (page: Page) => table(page).locator('caption');
const publishes = (console: Awaited<ReturnType<typeof open>>['console']) =>
  console.state.calls.filter(
    (call) => call.method === 'POST' && call.path === '/admin/v1/i18n/publish',
  );

test.describe('translations (A25d)', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('sets each key’s English, Pidgin and French side by side, every page read', async ({
    page,
  }) => {
    const { console } = await open(page);
    await expect(caption(page)).toHaveText('114 of 114 strings');
    const reads = console.state.calls.filter((call) => call.path === '/admin/v1/i18n');
    expect(
      reads.some((call) => call.query.includes('locale=en') && call.query.includes('cursor=100')),
    ).toBe(true);
    const n03 = rowOf(page, 'n03.title');
    await expect(n03.getByTestId('translations.pcm')).toContainText('Una don match!');
    await expect(n03.getByTestId('translations.pcm')).toContainText('Reviewed');
    await expect(n03.getByTestId('translations.en')).not.toContainText('Published');
    await expect(n03).toContainText('Notification N03');
    const n07 = rowOf(page, 'n07.title');
    await expect(n07.getByTestId('translations.fr')).toContainText('New Direct Spec');
    await expect(n07.getByTestId('translations.fr')).toContainText('Missing · shows English');
    await expect(n07.getByTestId('translations.pcm')).toContainText('Draft');
    await expect(rowOf(page, 'n20.body').getByTestId('translations.fr')).toContainText(
      'Machine · needs review',
    );
    await expect(rowOf(page, 'admin.nav.flags').getByTestId('translations.en')).toContainText(
      'Draft',
    );
    // Each key and each cell opens A25e (GAP-MOD02-131).
    await expect(
      rowOf(page, 'n07.title').getByRole('link', { name: 'n07.title in French' }),
    ).toHaveAttribute('href', '/comms/translations/n07.title?locale=fr');
    await expect(
      rowOf(page, 'n07.title').getByRole('link', { name: 'n07.title', exact: true }),
    ).toHaveAttribute('href', '/comms/translations/n07.title');
  });

  test('filters by status, searches keys and text, narrows by Used by and sorts', async ({
    page,
  }) => {
    await open(page);
    await page.getByRole('button', { name: 'Needs review', exact: true }).click();
    await expect(caption(page)).toHaveText('3 of 114 strings');
    await page.getByRole('button', { name: 'Ready to publish', exact: true }).click();
    await expect(caption(page)).toHaveText('2 of 114 strings');
    await page.getByRole('button', { name: 'Missing', exact: true }).click();
    await expect(caption(page)).toHaveText('112 of 114 strings');
    await page.getByRole('button', { name: 'All', exact: true }).click();
    await page.getByTestId('translations.search').fill('una DON');
    await expect(caption(page)).toHaveText('1 of 114 strings');
    await expect(rowOf(page, 'n03.title')).toBeVisible();
    await page.getByTestId('translations.search').fill('');
    await page.getByTestId('translations.used-by').selectOption({ label: 'Website' });
    await expect(caption(page)).toHaveText('110 of 114 strings');
    await expect(page.getByText('Showing 1–50 of 110')).toBeVisible();
    await table(page).getByRole('button', { name: 'Sort by Key' }).click();
    await expect(table(page).getByRole('row').nth(1)).toContainText('site.filler_109');
  });

  test('publishes each locale with something reviewed under one reason', async ({ page }) => {
    const { console } = await open(page);
    await page.getByRole('button', { name: 'Publish 3 changes' }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('Publish 3 changes?');
    await expect(dialog).toContainText('n03.title (pcm, fr), n20.body (pcm)');
    await dialog.getByLabel('Reason').fill(REASON);
    await dialog.getByRole('button', { name: 'Publish 3 changes' }).click();
    await expect(page.getByText('3 translations published · reason logged')).toBeVisible();
    expect(publishes(console).map((call) => call.body)).toEqual([
      { locale: 'pcm', reason: REASON },
      { locale: 'fr', reason: REASON },
    ]);
    await expect(page.getByTestId('translations.publish')).toBeDisabled();
    await expect(page.getByText('Nothing waiting to publish')).toBeVisible();
  });

  test('P-1015: a publish refused with reauth_required asks "Confirm it\'s you" once, then publishes every locale', async ({
    page,
  }) => {
    const { console } = await open(page);
    console.state.recentlyVerified = false;
    await page.getByRole('button', { name: 'Publish 3 changes' }).click();
    const dialog = page.getByRole('alertdialog');
    await dialog.getByLabel('Reason').fill(REASON);
    await dialog.getByRole('button', { name: 'Publish 3 changes' }).click();
    await expect(page.getByTestId('step-up')).toContainText('Needed to publish translations.');
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();
    await expect(page.getByText('3 translations published · reason logged')).toBeVisible();
    // The first locale refused, then sent again; the second sent once.
    expect(publishes(console).map((call) => (call.body as { locale: string }).locale)).toEqual([
      'pcm',
      'pcm',
      'fr',
    ]);
    expect(console.sent('POST /admin/v1/auth/step-up')).toHaveLength(1);
  });

  test('a locale refused is named; the others still publish', async ({ page }) => {
    const { console } = await open(page, {}, { publish: { pcm: 503 } });
    await page.getByRole('button', { name: 'Publish 3 changes' }).click();
    const dialog = page.getByRole('alertdialog');
    await dialog.getByLabel('Reason').fill(REASON);
    await dialog.getByRole('button', { name: 'Publish 3 changes' }).click();
    await expect(
      page.getByText(
        "Naija Pidgin not published: Publishing isn't available here yet: translation snapshots need their storage.",
      ),
    ).toBeVisible();
    await expect(page.getByText('1 translation published · reason logged')).toBeVisible();
    expect(publishes(console)).toHaveLength(2);
  });

  // P-1273 (TRX-1047): after a fresh import nothing is reviewed, yet English must be published
  // once; the API's pending counts offer it.
  test('a fresh import: nothing reviewed, the imported strings are offered and published', async ({
    page,
  }) => {
    const rows = translationRows().map((row) =>
      row.status === 'reviewed' ? { ...row, status: 'published' as const } : row,
    );
    const { console } = await open(page, {}, { rows, imported: { en: 4 } });
    await page.getByRole('button', { name: 'Publish 4 changes' }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('Publish 4 changes?');
    await expect(dialog).toContainText(
      '4 strings are marked published but not live yet (an import, or before the first publish); this publish makes them live.',
    );
    await dialog.getByLabel('Reason').fill(REASON);
    await dialog.getByRole('button', { name: 'Publish 4 changes' }).click();
    await expect(page.getByText('4 translations published · reason logged')).toBeVisible();
    expect(publishes(console).map((call) => call.body)).toEqual([{ locale: 'en', reason: REASON }]);
    await expect(page.getByTestId('translations.publish')).toBeDisabled();
    await expect(page.getByText('Nothing waiting to publish')).toBeVisible();
  });

  test('up to date: nothing reviewed and nothing imported, no publish is offered', async ({
    page,
  }) => {
    const rows = translationRows().map((row) =>
      row.status === 'reviewed' ? { ...row, status: 'published' as const } : row,
    );
    await open(page, {}, { rows });
    await expect(page.getByTestId('translations.publish')).toBeDisabled();
    await expect(page.getByText('Nothing waiting to publish')).toBeVisible();
  });

  test('without the pending counts, the reviewed rows decide, as before', async ({ page }) => {
    const { console } = await open(page, {}, { pendingFails: true });
    await page.getByRole('button', { name: 'Publish 3 changes' }).click();
    const dialog = page.getByRole('alertdialog');
    await dialog.getByLabel('Reason').fill(REASON);
    await dialog.getByRole('button', { name: 'Publish 3 changes' }).click();
    await expect(page.getByText('3 translations published · reason logged')).toBeVisible();
    expect(publishes(console).map((call) => (call.body as { locale: string }).locale)).toEqual([
      'pcm',
      'fr',
    ]);
  });

  test('without i18n.manage the page is refused', async ({ page }) => {
    await mockSystem(page);
    const console = await fakeConsoleApi(page, { permissions: ['catalogues.manage'] });
    answerTranslations(console);
    await page.goto('/comms/translations');
    await expect(page.getByRole('heading', { name: "You can't open this page" })).toBeVisible();
    await expect(table(page)).toHaveCount(0);
    await expect(page.getByTestId('translations.publish')).toHaveCount(0);
  });

  test('has no axe violations in light and dark, list and dialog', async ({ page }) => {
    await open(page);
    expect(await violations(page)).toEqual([]);
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    expect(await violations(page)).toEqual([]);
    await page.getByRole('button', { name: 'Publish 3 changes' }).click();
    await expect(page.getByRole('alertdialog')).toBeVisible();
    expect(await violations(page)).toEqual([]);
  });
});

test.describe('translations on a smaller screen', () => {
  test.use({ viewport: { width: 800, height: 900 } });

  test('reads the list without publishing', async ({ page }) => {
    await open(page);
    await expect(table(page)).toBeVisible();
    await expect(page.getByTestId('translations.publish')).toHaveCount(0);
    await expect(page.getByText('Publishing needs a larger screen.')).toBeVisible();
  });
});
