import { expect, test, type Page } from '@playwright/test';
import { violations } from './support/axe';
import { GOOD_CODE, fakeConsoleApi, type FakeState } from './support/console-api';
import { fontsReady } from './support/fonts';
import { mockSystem } from './support/shell';
import {
  answerTranslations,
  matchRows,
  translationRows,
  type TranslationsOptions,
} from './support/translations';

// Admin spec A25 `/comms/translations/:key` (MOD-02-ADM-04b), board A25e: one key in one
// language, `?locale=` (GAP-MOD02-131). A save is a draft by this admin; someone else marks it
// reviewed (rule 19). The ICU check and the preview run in the console with the API's parser
// (GAP-MOD02-134, -135). The fake answers as the API does (`support/translations.ts`).
const REASON = 'Native-speaker review of the push text.';

const open = async (
  page: Page,
  path: string,
  initial: Partial<Omit<FakeState, 'calls'>> = {},
  options: TranslationsOptions = {},
) => {
  await mockSystem(page);
  const console = await fakeConsoleApi(page, { permissions: ['i18n.manage'], ...initial });
  answerTranslations(console, { rows: [...translationRows(), ...matchRows()], ...options });
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await fontsReady(page);
  return { console };
};
type Console = Awaited<ReturnType<typeof open>>['console'];
const calls = (console: Console, method: string, suffix: string) =>
  console.state.calls.filter((call) => call.method === method && call.path.endsWith(suffix));
const value = (page: Page) => page.getByTestId('translation.value');
const reason = (page: Page) => page.getByTestId('rbac.reason');
const save = (page: Page) => page.getByTestId('translation.save');
const review = (page: Page) => page.getByTestId('translation.review');
const locales = (page: Page) => page.getByTestId('translation.locales');

test.describe('one translation (A25e)', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('opens from the list’s cell in that language, with English as the source', async ({
    page,
  }) => {
    await open(page, '/comms/translations');
    await page.getByRole('link', { name: 'n07.title in Naija Pidgin' }).click();
    await expect(page).toHaveURL(/\/comms\/translations\/n07\.title\?locale=pcm$/);
    await expect(page.getByRole('heading', { level: 1, name: 'n07.title' })).toBeVisible();
    await expect(locales(page).getByRole('link', { name: /Naija Pidgin/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(page.getByTestId('translation.source')).toContainText('New Direct Spec');
    await expect(value(page)).toHaveValue('Direct Spec don land');
  });

  test('opens the first language needing work, says what the key is, previews every form', async ({
    page,
  }) => {
    const { console } = await open(page, '/comms/translations/n21.body');
    expect(calls(console, 'GET', '/admin/v1/i18n')[0]?.query).toContain('key=n21.body');
    await expect(locales(page).getByRole('link', { name: /Naija Pidgin/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(
      page.getByText(
        'Body of the new-specs push · Used by Notification N21 · Up to 120 characters',
      ),
    ).toBeVisible();
    const preview = page.getByTestId('translation.preview');
    await expect(preview).toContainText('count = 1 (one): 1 new spec don land');
    await expect(preview).toContainText('count = 3 (other): 3 new specs don land');
    await expect(page.getByTestId('translation.status')).toContainText('Draft');
    expect(await violations(page)).toEqual([]);
  });

  test('catches a broken ICU message as it is typed, and sends nothing', async ({ page }) => {
    const { console } = await open(page, '/comms/translations/n21.body?locale=pcm');
    await value(page).fill('Your {count, plural, one {# new spec} } don ready.');
    await expect(
      page.getByText('ICU error at line 1, column 39: missing “other” form.'),
    ).toBeVisible();
    await expect(page.getByTestId('translation.preview')).toContainText(
      'Fix the ICU error to see the preview.',
    );
    await reason(page).fill(REASON);
    await save(page).click();
    await expect(page.getByTestId('rbac.error-summary')).toBeVisible();
    expect(calls(console, 'PUT', '/n21.body/pcm')).toHaveLength(0);
  });

  test('saves a draft with the reason, then holds the review for someone else', async ({
    page,
  }) => {
    const { console } = await open(page, '/comms/translations/n21.body?locale=pcm');
    await expect(review(page)).toBeEnabled();
    await value(page).fill('{count, plural, one {# new spec} other {# new specs}} don show');
    await expect(review(page)).toBeDisabled();
    await expect(page.getByTestId('translation.review-why')).toHaveText(
      'Save your change first: a review marks the saved text.',
    );
    await reason(page).fill(REASON);
    await save(page).click();
    await expect(
      page.getByText('Saved as a draft in Naija Pidgin.', { exact: false }),
    ).toBeVisible();
    const [put] = calls(console, 'PUT', '/n21.body/pcm');
    expect(put?.body).toEqual({
      value: '{count, plural, one {# new spec} other {# new specs}} don show',
      reason: REASON,
    });
    expect(put?.idempotencyKey).toBeTruthy();
    await expect(page.getByTestId('translation.own-edit')).toHaveText(
      'You edited this last, so someone else must review it. Ask a native Naija Pidgin speaker on the team.',
    );
    await expect(review(page)).toBeDisabled();
  });

  test('P-1015: a save refused with reauth_required asks "Confirm it\'s you", then saves with the same key', async ({
    page,
  }) => {
    const { console } = await open(page, '/comms/translations/n21.body?locale=pcm');
    await expect(review(page)).toBeEnabled();
    console.state.recentlyVerified = false;
    await value(page).fill('{count, plural, one {# new spec} other {# new specs}} don show');
    await reason(page).fill(REASON);
    await save(page).click();
    await expect(page.getByTestId('step-up')).toContainText('Needed to change a translation.');
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();
    await expect(
      page.getByText('Saved as a draft in Naija Pidgin.', { exact: false }),
    ).toBeVisible();
    const puts = calls(console, 'PUT', '/n21.body/pcm');
    expect(puts).toHaveLength(2);
    expect(puts[1]?.idempotencyKey).toBe(puts[0]?.idempotencyKey);
  });

  test('a first translation keeps English’s description, limit and ICU flag', async ({ page }) => {
    const { console } = await open(page, '/comms/translations/n21.body?locale=fr');
    await locales(page)
      .getByRole('link', { name: /English/ })
      .click();
    await expect(page).toHaveURL(/locale=en$/);
    await expect(page.getByTestId('translation.source')).toHaveCount(0);
    await page.goto('/comms/translations/n07.title?locale=fr');
    await expect(page.getByTestId('translation.review-why')).toHaveText(
      'Save a draft first: there is no text in French to review.',
    );
    await value(page).fill('Nouveau Direct Spec');
    await reason(page).fill(REASON);
    await save(page).click();
    await expect(page.getByTestId('translation.status')).toContainText('Draft');
    expect(calls(console, 'PUT', '/n07.title/fr')[0]?.body).toEqual({
      value: 'Nouveau Direct Spec',
      reason: REASON,
      description: null,
      max_length: null,
      is_icu: false,
    });
  });

  test('marks someone else’s draft reviewed with the reason', async ({ page }) => {
    const { console } = await open(page, '/comms/translations/n21.body?locale=pcm');
    await review(page).click();
    await expect(page.getByTestId('rbac.error-summary')).toContainText('Reason');
    expect(calls(console, 'POST', '/n21.body/pcm/review')).toHaveLength(0);
    await reason(page).fill(REASON);
    await review(page).click();
    await expect(
      page.getByText('Marked reviewed in Naija Pidgin.', { exact: false }),
    ).toBeVisible();
    expect(calls(console, 'POST', '/n21.body/pcm/review')[0]?.body).toEqual({ reason: REASON });
    await expect(page.getByTestId('translation.status')).toContainText('Reviewed');
    await expect(page.getByTestId('translation.review-why')).toHaveText(
      'Already reviewed. It goes live at the next publish.',
    );
  });

  test('P-1015: a review refused with reauth_required asks "Confirm it\'s you", then marks it reviewed', async ({
    page,
  }) => {
    const { console } = await open(page, '/comms/translations/n21.body?locale=pcm');
    await expect(review(page)).toBeEnabled();
    console.state.recentlyVerified = false;
    await reason(page).fill(REASON);
    await review(page).click();
    await expect(page.getByTestId('step-up')).toContainText('Needed to review a translation.');
    await page.getByTestId('step-up.code').fill(GOOD_CODE);
    await page.getByTestId('step-up.confirm').click();
    await expect(
      page.getByText('Marked reviewed in Naija Pidgin.', { exact: false }),
    ).toBeVisible();
    expect(calls(console, 'POST', '/n21.body/pcm/review')).toHaveLength(2);
  });

  test('says why a save was refused: live text before a first publish, or a brand word', async ({
    page,
  }) => {
    await open(page, '/comms/translations/n21.body?locale=pcm', {}, { save: 'publish_first' });
    await value(page).fill('{count, plural, one {# spec} other {# specs}}');
    await reason(page).fill(REASON);
    await save(page).click();
    await expect(page.getByTestId('translation.refusal')).toHaveText(
      'This text is live and Naija Pidgin has never been published. Publish Naija Pidgin once before changing it.',
    );

    await open(page, '/comms/translations/n21.body?locale=pcm', {}, { save: 'not_allowed' });
    await value(page).fill('{count, plural, one {# spec} other {# specs}}');
    await reason(page).fill(REASON);
    await save(page).click();
    await expect(page.getByTestId('rbac.error-summary')).toContainText(
      'The brand name and the slogan are never translated.',
    );
    await expect(page.getByTestId('translation.refusal')).toHaveCount(0);
  });

  test('a key that does not exist says so', async ({ page }) => {
    await open(page, '/comms/translations/n99.nothing');
    await expect(page.getByTestId('translation.unknown')).toContainText(
      'No text has the key n99.nothing.',
    );
    await page.getByRole('link', { name: 'Back to Translations' }).click();
    await expect(page).toHaveURL(/\/comms\/translations$/);
  });

  test('needs i18n.manage', async ({ page }) => {
    await open(page, '/comms/translations/n21.body', { permissions: [] });
    await expect(page.getByRole('heading', { name: "You can't open this page" })).toBeVisible();
  });
});

test.describe('one translation on a smaller screen', () => {
  test.use({ viewport: { width: 800, height: 900 } });

  test('shows the text and its status, and editing waits for a larger screen', async ({ page }) => {
    await open(page, '/comms/translations/n21.body?locale=pcm');
    await expect(page.getByText('Editing a translation needs a larger screen.')).toBeVisible();
    await expect(value(page)).toHaveCount(0);
    await expect(save(page)).toHaveCount(0);
    await expect(page.getByTestId('translation.status')).toContainText('Draft');
  });
});
