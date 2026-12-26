import { expect, test, type Page } from '@playwright/test';
import {
  APP_WITH_SENTRY_URL,
  SENTRY_APP_ENV,
  SENTRY_DSN,
  SENTRY_RELEASE,
} from '../playwright.config';
import { openShell } from './support/shell';

// P-1088 (TRX-864, 1MM-STD-12 section 7.5): the console reports errors to its own Sentry project
// when its build has `VITE_ADMIN_SENTRY_DSN`, scrubbed, with navigation breadcrumbs only (no
// clicks, console, fetch or XHR: console screens name members); without one it loads no Sentry
// code and calls no Sentry host. The envelopes are answered here and read, as the web app's
// suite does (apps/web/e2e/errors.spec.ts).

const SENTRY_HOST = new URL(SENTRY_DSN).host;

/** The body of every Sentry envelope the page sends. */
const collectEnvelopes = async (page: Page) => {
  const bodies: string[] = [];
  await page.route(`https://${SENTRY_HOST}/**`, async (route) => {
    bodies.push(route.request().postData() ?? '');
    await route.fulfill({
      status: 200,
      json: {},
      headers: { 'access-control-allow-origin': '*' },
    });
  });
  return bodies;
};

interface Breadcrumb {
  category?: string;
  message?: string;
  data?: Record<string, unknown>;
}

interface SentryEvent {
  breadcrumbs?: Breadcrumb[];
  extra?: Record<string, unknown>;
  environment?: string;
  release?: string;
  exception?: { values?: Array<{ type?: string; value?: string }> };
  user?: unknown;
  request?: { url?: string; headers?: Record<string, string>; cookies?: unknown };
}

/** An envelope is lines of JSON: a header, then an item header and its payload, repeated. */
const eventsIn = (bodies: string[]): SentryEvent[] =>
  bodies.flatMap((body) => {
    const lines = body.split('\n').filter(Boolean);
    const events: SentryEvent[] = [];
    for (let i = 1; i + 1 < lines.length; i += 2) {
      const header = JSON.parse(lines[i] ?? '{}') as { type?: string };
      if (header.type === 'event') events.push(JSON.parse(lines[i + 1] ?? '{}') as SentryEvent);
    }
    return events;
  });

// What an admin's screen holds: a member's name, address and number, and a session value.
const PLANTED = {
  name: 'Ada Obi',
  mail: 'member@example.com',
  phone: '+2348031234567',
  token: 'opaque-session-value-1234567890abcdef',
};

test.describe('error reporting with a Sentry DSN', () => {
  test.use({ baseURL: APP_WITH_SENTRY_URL });

  test('an error is reported scrubbed, with navigation breadcrumbs only', async ({ page }) => {
    const bodies = await collectEnvelopes(page);
    await page
      .context()
      .addCookies([{ name: 'admin_session', value: PLANTED.token, url: APP_WITH_SENTRY_URL }]);
    await openShell(page, '/members');
    // The SDK is its own chunk: wait until it has loaded and taken the global handlers.
    await page.waitForLoadState('networkidle');

    // A move inside the console (a navigation breadcrumb), then what must never become one: a
    // click, a console line, a request with a query.
    await page.getByTestId('shell.brand.home').click();
    await expect(page).toHaveURL(/\/overview$/);
    await page.evaluate(async (planted) => {
      console.log(`opened ${planted.name} <${planted.mail}>`);
      await fetch(`/admin/v1/members?q=${encodeURIComponent(planted.phone)}`).catch(() => null);
    }, PLANTED);
    await page.getByRole('heading', { level: 1 }).click();
    await page.evaluate((planted) => {
      setTimeout(() => {
        throw new Error(`Could not open ${planted.mail} (${planted.phone}) with ${planted.token}`);
      }, 0);
    }, PLANTED);

    await expect.poll(() => eventsIn(bodies).length).toBeGreaterThan(0);
    const [event] = eventsIn(bodies);
    expect(event?.environment).toBe(SENTRY_APP_ENV);
    expect(event?.release).toBe(SENTRY_RELEASE);
    expect(event?.user).toBeUndefined();
    expect(event?.request?.cookies).toBeUndefined();
    expect(Object.keys(event?.request?.headers ?? {})).toEqual(['User-Agent']);
    expect(event?.exception?.values?.[0]?.value).toContain('Could not open');

    const categories = (event?.breadcrumbs ?? []).map((crumb) => crumb.category);
    expect(categories).toContain('navigation');
    expect(categories.filter((category) => category !== 'navigation')).toEqual([]);

    const sent = bodies.join('\n');
    for (const secret of Object.values(PLANTED)) expect(sent).not.toContain(secret);
    expect(sent).not.toContain(encodeURIComponent(PLANTED.phone));
  });
});

test.describe('error reporting without a DSN', () => {
  test('loads no Sentry code and calls no Sentry host', async ({ page }) => {
    const scripts: string[] = [];
    const hosts = new Set<string>();
    page.on('request', (request) => {
      hosts.add(new URL(request.url()).host);
      if (request.resourceType() === 'script') scripts.push(request.url());
    });
    await openShell(page, '/members');
    await page.waitForLoadState('networkidle');
    await page.evaluate(() => {
      setTimeout(() => {
        throw new Error('nobody hears this');
      }, 0);
    });
    await page.waitForTimeout(500);
    expect(scripts.filter((url) => url.toLowerCase().includes('sentry'))).toEqual([]);
    expect(hosts.has(SENTRY_HOST)).toBe(false);
  });
});
