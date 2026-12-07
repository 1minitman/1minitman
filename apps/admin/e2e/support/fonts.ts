import { expect, type Page } from '@playwright/test';

/**
 * Waits until the console's bundled font has loaded, so a test that measures layout measures
 * the text as it ships and never in the fallback font. Call it once the page has drawn text.
 */
export const fontsReady = async (page: Page) => {
  await page.evaluate(() => document.fonts.ready);
  // Fails when the font was never requested or did not load: the wait above would then pass
  // with nothing loaded.
  expect(
    await page.evaluate(() => document.fonts.check('500 14px "Manrope Variable"')),
    'the bundled font is loaded',
  ).toBe(true);
};
