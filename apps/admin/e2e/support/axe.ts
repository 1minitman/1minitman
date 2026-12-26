import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';

const WCAG = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
// The widths of the console (admin spec section 1.5): desktop, small laptop, tablet, phone.
export const WIDTHS = [1280, 1024, 768, 375];

/**
 * Runs axe with the WCAG A/AA tags. `include` limits the scan to one region (P-1079: the main
 * region of each page in a sweep whose shell is scanned in full elsewhere).
 */
export const violations = async (page: Page, { include }: { include?: string } = {}) => {
  // Colours cross-fade for up to 150 ms. Scan once every running fade has finished, so a
  // colour is never read half-way.
  await page.evaluate(async () => {
    await Promise.allSettled(
      document
        .getAnimations()
        .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
        .map((animation) => animation.finished),
    );
  });
  const builder = new AxeBuilder({ page }).withTags(WCAG);
  const results = await (include ? builder.include(include) : builder).analyze();
  return results.violations.map((violation) => ({
    rule: violation.id,
    nodes: violation.nodes.map((node) => node.target.join(' ')),
  }));
};
