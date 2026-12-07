import { expect, test, type Page } from '@playwright/test';
import { API_URL, APP_ENV, APP_WITH_SENTRY_URL, RELEASE } from '../playwright.config';
import { answerHealth, expectNoAxeViolations, expectNoHorizontalScroll, HEALTH } from './support';

/**
 * A response the contract forbids and the screen cannot render: React throws while rendering
 * the status line, which is the failure the error boundary exists for.
 */
const UNRENDERABLE_HEALTH = { ...HEALTH, environment: {} };

test.describe('the error boundary', () => {
  test('shows a way forward in place of a blank page', async ({ page }) => {
    await answerHealth(page, UNRENDERABLE_HEALTH);
    await page.goto('/');

    const fallback = page.getByTestId('web.error.fallback');
    await expect(fallback).toBeVisible();
    await expect(fallback.getByRole('alert')).not.toBeEmpty();
    await expect(page.getByTestId('web.status.api')).toHaveCount(0);
    await expectNoHorizontalScroll(page);
    await expectNoAxeViolations(page);

    // The button reloads the page; with the API answering properly the shell is back.
    await page.unroute('**/health');
    await answerHealth(page, HEALTH);
    await page.getByTestId('web.error.retry').click();
    await expect(page.getByTestId('web.status.api')).toContainText(HEALTH.environment);
    await expect(fallback).toHaveCount(0);
  });
});

/** The items of every Sentry envelope the page sends, parsed. */
const collectEnvelopes = async (page: Page) => {
  const bodies: string[] = [];
  await page.route('https://sentry.e2e.invalid/**', async (route) => {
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

test.describe('error reporting with a Sentry DSN', () => {
  test.use({ baseURL: APP_WITH_SENTRY_URL });

  // What a payment return address and a careless error message could carry.
  const SECRETS = ['member@example.com', 'tx-ref-12345', 'eyJhbGciOiJIUzI1NiJ9.e30.c2lnbmF0dXJl'];

  test('a render error is reported once, with nothing personal in it', async ({ page }) => {
    const bodies = await collectEnvelopes(page);
    await answerHealth(page, UNRENDERABLE_HEALTH, APP_WITH_SENTRY_URL);
    await page
      .context()
      .addCookies([{ name: 'session', value: 'cookie-value-98765', url: APP_WITH_SENTRY_URL }]);
    await page.goto(`/?email=${SECRETS[0]}&tx_ref=${SECRETS[1]}#token=${SECRETS[2]}`);

    await expect(page.getByTestId('web.error.fallback')).toBeVisible();
    await expect.poll(() => eventsIn(bodies).length).toBeGreaterThan(0);
    await page.waitForLoadState('networkidle');

    const events = eventsIn(bodies);
    expect(events).toHaveLength(1);
    const [event] = events;
    // The error itself, and React's component stack chained to it as its cause.
    expect(event?.exception?.values?.map((value) => value.type)).toEqual([
      'React ErrorBoundary Error',
      'Error',
    ]);
    expect(event?.environment).toBe(APP_ENV);
    expect(event?.release).toBe(RELEASE);
    expect(event?.user).toBeUndefined();
    expect(event?.request?.cookies).toBeUndefined();
    expect(event?.request?.url).toBe(`${APP_WITH_SENTRY_URL}/`);
    expect(Object.keys(event?.request?.headers ?? {})).toEqual(['User-Agent']);

    const sent = bodies.join('\n');
    for (const secret of [...SECRETS, 'cookie-value-98765']) expect(sent).not.toContain(secret);
  });

  test('an error outside React is reported, scrubbed', async ({ page }) => {
    const bodies = await collectEnvelopes(page);
    await answerHealth(page, HEALTH, APP_WITH_SENTRY_URL);
    await page.goto('/');
    await expect(page.getByTestId('web.status.api')).toContainText(HEALTH.environment);
    // The SDK is its own chunk: wait until it has loaded and taken the global handlers.
    await page.waitForLoadState('networkidle');

    await page.evaluate((secrets) => {
      setTimeout(() => {
        throw new Error(
          `Could not charge ${secrets[0]} at https://pay.example/return?tx_ref=${secrets[1]} with Bearer ${secrets[2]}`,
        );
      }, 0);
    }, SECRETS);

    await expect.poll(() => eventsIn(bodies).length).toBeGreaterThan(0);
    const value = eventsIn(bodies)[0]?.exception?.values?.[0]?.value ?? '';
    expect(value).toContain('Could not charge');
    expect(value).toContain('https://pay.example/return');
    for (const secret of SECRETS) expect(bodies.join('\n')).not.toContain(secret);
    // The page itself is untouched: the shell still stands.
    await expect(page.getByTestId('web.error.fallback')).toHaveCount(0);
  });

  test('a rejected object and the trail before it are reported with nothing personal', async ({
    page,
  }) => {
    // What a member's session leaves behind: a phone number, a one-time code, a reference.
    const planted = {
      phone: '+2348031234567',
      token: 'opaque-session-value-1234567890abcdef',
      name: 'Ada Obi',
      reference: 'tx-ref-PATH777',
      mail: 'member@example.com',
    };
    const bodies = await collectEnvelopes(page);
    await answerHealth(page, HEALTH, APP_WITH_SENTRY_URL);
    await page.route(`${API_URL}/health?**`, (route) =>
      route.fulfill({
        json: HEALTH,
        headers: { 'access-control-allow-origin': APP_WITH_SENTRY_URL },
      }),
    );
    await page.goto('/');
    await expect(page.getByTestId('web.status.api')).toContainText(HEALTH.environment);
    await page.waitForLoadState('networkidle');

    // A request with a query, a move to an address with a reference in its path, a click:
    // each becomes a breadcrumb. Then a promise is rejected with an API-like object.
    await page.evaluate(
      async ([api, secrets]) => {
        await fetch(
          `${api}/health?email=${secrets.mail}&phone=${encodeURIComponent(secrets.phone)}`,
        );
        history.pushState({}, '', `/billing/return/${secrets.reference}?phone=${secrets.phone}`);
      },
      [API_URL, planted] as const,
    );
    await page.getByRole('heading', { level: 1 }).click();
    await page.evaluate((secrets) => {
      void Promise.reject({
        phone: secrets.phone,
        token: secrets.token,
        name: secrets.name,
        detail: `No plan for ${secrets.mail} (${secrets.phone})`,
      });
    }, planted);

    await expect.poll(() => eventsIn(bodies).length).toBeGreaterThan(0);
    const [event] = eventsIn(bodies);
    const categories = (event?.breadcrumbs ?? []).map((crumb) => crumb.category);
    expect(categories).toEqual(expect.arrayContaining(['fetch', 'navigation', 'ui.click']));
    expect(event?.request?.url).toBe(`${APP_WITH_SENTRY_URL}/billing/return/[id]`);
    expect(event?.extra?.__serialized__).toBeUndefined();

    const sent = bodies.join('\n');
    for (const secret of Object.values(planted)) expect(sent).not.toContain(secret);
    expect(sent).not.toContain(encodeURIComponent(planted.phone));
  });
});
