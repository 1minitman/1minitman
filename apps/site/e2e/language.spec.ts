import { expect, test, type Page } from '@playwright/test';
import { QUIET_CONFIG, stubConfig } from './config-stub';

// W04 language switcher and the first-visit suggestion (MOD-02-WEB-01b). The config read is
// answered by the test; with no answer the switcher keeps every built language (pre-ruled Q2).
test.skip(Boolean(process.env.SITE_BASE_URL), 'runs against the local build');

const LOCALES = [
  { code: 'en', native_name: 'English', enabled: true },
  { code: 'pcm', native_name: 'Naijá', enabled: true },
  { code: 'fr', native_name: 'Français', enabled: true },
];
const withLocales = (locales = LOCALES) => ({ ...QUIET_CONFIG, locales });

const items = (page: Page, place = 'footer') =>
  page.getByTestId(`${place}.language.menu`).locator('li:not([hidden]) a');

const cookie = async (page: Page) =>
  (await page.context().cookies()).find((c) => c.name === 'mm_locale')?.value;

test('the switcher names the language, lists every one in its own language, and the alternates match', async ({
  page,
}) => {
  await stubConfig(page, withLocales());
  await page.goto('/fr/');
  const button = page.getByTestId('header.language.button');
  await expect(button).toHaveAttribute('aria-label', 'Language: Français');
  await expect(button).toContainText('Français');

  await button.click();
  const links = items(page, 'header');
  await expect(links).toHaveText(['English', 'Naijá', 'Français']);
  await expect(links.nth(1)).toHaveAttribute('lang', 'pcm');
  await expect(links.nth(1)).toHaveAttribute('hreflang', 'pcm');
  await expect(links.nth(2)).toHaveAttribute('aria-current', 'true');

  // Alternates are absolute on the site's own address; the links are paths: compare the paths.
  const hrefs = await links.evaluateAll((all) => all.map((a) => a.getAttribute('href')));
  const alternates = await page
    .locator('link[rel="alternate"]:not([hreflang="x-default"])')
    .evaluateAll((all) => all.map((l) => new URL((l as HTMLLinkElement).href).pathname));
  expect(hrefs).toEqual(alternates);
});

test('works without JavaScript: every built language is a real link', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto('/');
  await page.getByTestId('footer.language.button').click();
  await expect(items(page)).toHaveText(['English', 'Naijá', 'Français']);
  await context.close();
});

test('a language the config disables is hidden, never the page’s own; the config names it', async ({
  page,
}) => {
  await stubConfig(
    page,
    withLocales([
      { code: 'en', native_name: 'English', enabled: true },
      { code: 'pcm', native_name: 'Naija Pidgin', enabled: true },
      { code: 'fr', native_name: 'Français', enabled: false },
    ]),
  );
  await page.goto('/');
  await page.getByTestId('footer.language.button').click();
  await expect(items(page)).toHaveText(['English', 'Naija Pidgin']);

  await page.goto('/fr/');
  await page.getByTestId('footer.language.button').click();
  await expect(items(page)).toHaveText(['English', 'Naija Pidgin', 'Français']);
});

test('the API down: every built language stays', async ({ page }) => {
  await stubConfig(page, null);
  await page.goto('/');
  await page.getByTestId('footer.language.button').click();
  await expect(items(page)).toHaveText(['English', 'Naijá', 'Français']);
});

test('switching goes to the same page in that language, keeps the anchor, and stores the choice', async ({
  page,
}) => {
  await stubConfig(page, withLocales());
  await page.goto('/offline/#main');
  await page.getByTestId('footer.language.button').click();
  await items(page).filter({ hasText: 'Naijá' }).click();
  await expect(page).toHaveURL(/\/pcm\/offline\/#main$/);
  await expect(page.locator('html')).toHaveAttribute('lang', 'pcm');
  expect(await cookie(page)).toBe('pcm');
  // A stored choice never redirects: the English page stays English.
  await page.goto('/');
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
});

test('a page in English only links the other languages to it, marked "(English)"', async ({
  page,
}) => {
  await stubConfig(page, withLocales());
  await page.goto('/sw-kill/');
  await page.getByTestId('footer.language.button').click();
  await expect(items(page)).toHaveText(['English', 'Naijá (English)', 'Français (English)']);
  for (const href of await items(page).evaluateAll((all) =>
    all.map((a) => a.getAttribute('href')),
  )) {
    expect(href).toBe('/sw-kill');
  }
  await expect(page.locator('link[rel="alternate"][hreflang="fr"]')).toHaveCount(0);
});

test('Escape closes the list and gives the focus back', async ({ page }) => {
  await stubConfig(page, withLocales());
  await page.goto('/');
  const button = page.getByTestId('header.language.button');
  await button.click();
  await expect(page.getByTestId('header.language')).toHaveAttribute('open', '');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('header.language')).not.toHaveAttribute('open', '');
  await expect(button).toBeFocused();
});

test.describe('first-visit suggestion', () => {
  test.use({ locale: 'fr-FR' });

  test('a French browser on an English page is offered French, once; never redirected', async ({
    page,
  }) => {
    await stubConfig(page, withLocales());
    await page.goto('/');
    await expect(page).toHaveURL(/\/$/);
    const bar = page.getByTestId('language.suggestion.fr');
    await expect(bar).toBeVisible();
    await expect(bar).toHaveAttribute('lang', 'fr');
    await expect(bar.getByRole('link')).toHaveAttribute('href', '/fr/');
    await expect(page.getByTestId('language.suggestion.pcm')).toBeHidden();

    await bar.getByRole('button').click();
    await expect(bar).toBeHidden();
    expect(await cookie(page)).toBe('en');
    await page.reload();
    await expect(page.getByTestId('language.suggestion.fr')).toBeHidden();
  });

  test('accepting stores the choice and opens the same page in French', async ({ page }) => {
    await stubConfig(page, withLocales());
    await page.goto('/offline/');
    await page.getByTestId('language.suggestion.fr').getByRole('link').click();
    await expect(page).toHaveURL(/\/fr\/offline\/$/);
    expect(await cookie(page)).toBe('fr');
  });

  test('not when French is disabled, and not on a French page', async ({ page }) => {
    await stubConfig(
      page,
      withLocales([
        { code: 'en', native_name: 'English', enabled: true },
        { code: 'fr', native_name: 'Français', enabled: false },
      ]),
    );
    await page.goto('/');
    await expect(page.getByTestId('language.suggestion.fr')).toBeHidden();
    await page.goto('/fr/');
    await expect(page.locator('[data-language-suggestion]')).toHaveCount(0);
  });
});

test('an English browser is never offered another language', async ({ page }) => {
  await stubConfig(page, withLocales());
  await page.goto('/');
  // Let the config arrive before checking.
  await page.waitForLoadState('networkidle');
  await expect(page.locator('[data-language-suggestion]:not([hidden])')).toHaveCount(0);
});
