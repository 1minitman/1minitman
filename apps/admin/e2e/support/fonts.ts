import { expect, type Page } from '@playwright/test';

/**
 * Waits until the console's bundled font has loaded, so a test that measures layout measures
 * the text as it ships and never in the fallback font. Call it once the page has drawn text.
 */
export const fontsReady = async (page: Page) => {
  await page.evaluate(() => document.fonts.ready);
  // The wait above also resolves when a font failed to load or was never declared, so both
  // cases are checked here.
  const state = await page.evaluate(() => ({
    // False when the font is declared but the face this text needs did not load. True for a
    // family with no @font-face at all, which is why `loaded` is checked as well.
    usable: document.fonts.check('500 14px "Manrope Variable"'),
    // False when the import is dropped or the family renamed: no face is declared, so none
    // is loaded. Only the subsets the page uses load; the others stay unloaded.
    loaded: [...document.fonts].some(
      (face) => face.family.includes('Manrope') && face.status === 'loaded',
    ),
  }));
  expect(state, 'the bundled font is declared and loaded').toEqual({ usable: true, loaded: true });
};
