import type { BrowserContext, Page } from '@playwright/test';

// Every page reads GET /public/v1/config in the browser (W06, MOD-02-WEB-02). The browser tests
// run without an API, so they answer it here: by default with no banner and no maintenance, the
// state of a quiet day. A test that needs another state routes the address itself.

export const QUIET_CONFIG = {
  banner: null,
  maintenance: {
    enabled: false,
    message: null,
    until: null,
    status_url: null,
    exempt_forms: ['safety_report'],
  },
  app: {},
  locales: [],
  contacts: {},
  help_cache_limit: 50,
};

/** The only address the pages call outside their own origin: the website's own API. */
export const CONFIG_PATH = '/public/v1/config';

/** Answers the config read with `body`, or fails it when `body` is null (the API is down). */
export async function stubConfig(target: Page | BrowserContext, body: unknown = QUIET_CONFIG) {
  await target.route(`**${CONFIG_PATH}`, (route) =>
    body === null
      ? route.abort('connectionfailed')
      : route.fulfill({ json: body, headers: { 'access-control-allow-origin': '*' } }),
  );
}
