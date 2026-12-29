import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';

const WCAG = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
// The widths of the console (admin spec section 1.5): desktop, small laptop, tablet, phone.
export const WIDTHS = [1280, 1024, 768, 375];

// Colours cross-fade for up to 150 ms. Scan once every running fade has finished, so a colour
// is never read half-way.
const settle = (page: Page) =>
  page.evaluate(async () => {
    await Promise.allSettled(
      document
        .getAnimations()
        .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
        .map((animation) => animation.finished),
    );
  });

/**
 * Runs axe with the WCAG A/AA tags. `include` limits the scan to one region (P-1079: the main
 * region of each page in a sweep whose shell is scanned in full elsewhere).
 */
export const violations = async (page: Page, { include }: { include?: string } = {}) => {
  await settle(page);
  const builder = new AxeBuilder({ page }).withTags(WCAG);
  const results = await (include ? builder.include(include) : builder).analyze();
  return results.violations.map((violation) => ({
    rule: violation.id,
    nodes: violation.nodes.map((node) => node.target.join(' ')),
  }));
};

/**
 * P-1181 (P-1174 sweep): runs only the named axe rules, best-practice ones included, and returns
 * what they flag: violations and the nodes axe could not decide ("incomplete"), so a rule that
 * needs review fails as well. `include` limits the scan to one region, as in `violations`.
 */
export const ruleFindings = async (
  page: Page,
  rules: string[],
  { include }: { include?: string } = {},
) => {
  await settle(page);
  const builder = new AxeBuilder({ page }).withRules(rules);
  const results = await (include ? builder.include(include) : builder).analyze();
  return [...results.violations, ...results.incomplete].map((finding) => ({
    rule: finding.id,
    nodes: finding.nodes.map((node) => node.target.join(' ')),
  }));
};
