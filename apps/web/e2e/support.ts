import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, type Request } from '@playwright/test';
import { API_URL, APP_URL } from '../playwright.config';

/** The API's answer to `GET /health`, as the contract types it. */
export const HEALTH = {
  status: 'ok',
  service: 'api',
  version: '0.1.0',
  environment: 'local',
  time: '2026-12-07T00:00:00.000Z',
} as const;

const cors = (origin: string) => ({
  'access-control-allow-origin': origin,
  'access-control-allow-credentials': 'true',
});

/** Answers `GET /health` with `body`; pass `null` for an API that cannot be reached. */
export const answerHealth = async (page: Page, body: unknown, origin = APP_URL) => {
  await page.route(`${API_URL}/health`, (route) =>
    body === null
      ? route.abort('connectionrefused')
      : route.fulfill({ json: body, headers: cors(origin) }),
  );
};

/** Every request the page makes to a host other than its own and the API's. */
export const recordOtherHosts = (page: Page, origin = APP_URL): Request[] => {
  const seen: Request[] = [];
  page.on('request', (request) => {
    const url = request.url();
    if (!url.startsWith(origin) && !url.startsWith(API_URL) && !url.startsWith('data:'))
      seen.push(request);
  });
  return seen;
};

/** axe: no violation of WCAG 2.2 A and AA [TR §2.4]. */
export const expectNoAxeViolations = async (page: Page) => {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(results.violations.map((violation) => violation.id)).toEqual([]);
};

/**
 * P-1181 (P-1174 sweep): runs only the named axe rules, best-practice ones included, and expects
 * no finding: neither a violation nor a node axe could not decide ("incomplete").
 */
export const expectNoAxeFindings = async (page: Page, rules: string[]) => {
  const results = await new AxeBuilder({ page }).withRules(rules).analyze();
  expect(
    [...results.violations, ...results.incomplete].map((finding) => ({
      rule: finding.id,
      nodes: finding.nodes.map((node) => node.target.join(' ')),
    })),
  ).toEqual([]);
};

export const expectNoHorizontalScroll = async (page: Page) => {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
};
