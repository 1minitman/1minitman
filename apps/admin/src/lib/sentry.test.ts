import { describe, expect, it } from 'vitest';
import { ADMIN_BREADCRUMBS, keepBreadcrumb, scrubEvent } from './sentry';

// P-1088 (TRX-864): the console's Sentry records navigation breadcrumbs only (no clicks,
// console, fetch or XHR: console screens name members) and scrubs what it sends. What really
// leaves the browser is tested by Playwright against a build with a DSN.

describe('admin Sentry breadcrumbs', () => {
  it('turns on history only', () => {
    expect(ADMIN_BREADCRUMBS).toEqual({
      console: false,
      dom: false,
      fetch: false,
      xhr: false,
      sentry: false,
      history: true,
    });
  });

  it('drops every breadcrumb but a navigation, which it scrubs', () => {
    for (const category of ['ui.click', 'ui.input', 'console', 'fetch', 'xhr', undefined]) {
      expect(keepBreadcrumb({ category, message: 'Ada Obi' })).toBeNull();
    }
    const kept = keepBreadcrumb({
      category: 'navigation',
      data: { from: '/members', to: '/members?email=member@example.com' },
    });
    expect(kept?.category).toBe('navigation');
    expect(JSON.stringify(kept)).not.toContain('member@example.com');
  });
});

describe('scrubEvent', () => {
  it('removes the user, cookies, body, query and every header but the browser', () => {
    const out = scrubEvent({
      type: undefined,
      user: { id: 'u1' },
      extra: { __serialized__: { name: 'Ada Obi' } },
      request: {
        url: 'https://admin.example.invalid/members',
        cookies: { admin_session: 'abc' },
        data: '{"note":"x"}',
        query_string: 'q=1',
        headers: { 'User-Agent': 'Chrome', Cookie: 'admin_session=abc', Referer: 'x' },
      },
    });
    expect(out.user).toBeUndefined();
    expect(out.extra?.__serialized__).toBeUndefined();
    expect(out.request).toEqual({
      url: 'https://admin.example.invalid/members',
      headers: { 'User-Agent': 'Chrome' },
    });
  });
});
