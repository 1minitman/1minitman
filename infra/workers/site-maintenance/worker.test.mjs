// node --test infra/workers/site-maintenance/worker.test.mjs
// MOD-02-WEB-02b: the four cases the coordinator named (maintenance off, a listed path in
// maintenance, an exempt form, a config that cannot be read), plus the route matching and the
// Retry-After arithmetic.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker, { matchedForm, retryAfter } from './worker.js';

const CONFIG_URL = 'https://api.example.test/public/v1/config';
const SECRET = 'origin-secret-for-tests-only';
const env = {
  CONFIG_URL,
  ORIGIN_SHARED_SECRET: SECRET,
  FORMS: JSON.stringify({
    'example.test/contact*': 'contact',
    'example.test/help/report*': 'safety_report',
  }),
};
const W39 = '<!doctype html><title>Something broke</title>';

/** Runs the Worker with a fake network: `config` is the API's answer (or an Error / a status). */
async function run(path, { config, method = 'GET', workerEnv = env, page = W39 } = {}) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (target, options) => {
    const url = String(target instanceof Request ? target.url : target);
    calls.push(url);
    if (url === CONFIG_URL) {
      calls.configHeaders = new Headers(options?.headers);
      // The origin lock: no secret, or no client address, is a 404 (the Worker then fails open).
      if (
        calls.configHeaders.get('x-origin-secret') !== SECRET ||
        !calls.configHeaders.get('cf-connecting-ip')
      ) {
        return new Response('not found', { status: 404 });
      }
      if (config instanceof Error) throw config;
      if (typeof config === 'number') return new Response('no', { status: config });
      return Response.json(config);
    }
    if (url.endsWith('/500')) {
      if (page === null) return new Response('', { status: 404 });
      // Behind Access: the page redirects to sign in. A fetch that follows redirects ends on
      // the sign-in page (200, HTML); only a manual one sees the 302.
      if (page === 'access') {
        return options?.redirect === 'manual'
          ? new Response(null, {
              status: 302,
              headers: { location: 'https://x.cloudflareaccess.com/' },
            })
          : new Response('<html>Sign in with Cloudflare Access</html>', { status: 200 });
      }
      if (page === 'headers') {
        return new Response(W39, {
          headers: {
            ...SITE_SECURITY,
            'cache-control': 'public, max-age=600',
            'set-cookie': 'a=b',
          },
        });
      }
      return new Response(page);
    }
    return new Response('the page', { status: 200 });
  };
  try {
    const response = await worker.fetch(
      new Request(`https://example.test${path}`, {
        method,
        headers: { 'CF-Connecting-IP': '203.0.113.7' },
      }),
      workerEnv,
    );
    return { response, calls, text: method === 'HEAD' ? '' : await response.text() };
  } finally {
    globalThis.fetch = original;
  }
}

const state = (fields = {}) => ({
  banner: null,
  maintenance: {
    enabled: true,
    message: null,
    until: null,
    status_url: null,
    exempt_forms: ['safety_report'],
    ...fields,
  },
});

test('maintenance off: a listed path passes through to the page', async () => {
  const { response, text } = await run('/contact', { config: state({ enabled: false }) });
  assert.equal(response.status, 200);
  assert.equal(text, 'the page');
});

test('maintenance on: a listed path answers 503 with Retry-After and the W39 page', async () => {
  const until = new Date(Date.now() + 90_000).toISOString();
  const { response, text } = await run('/contact/thanks', { config: state({ until }) });
  assert.equal(response.status, 503);
  const seconds = Number(response.headers.get('retry-after'));
  assert.ok(seconds >= 89 && seconds <= 90, String(seconds));
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-robots-tag'), 'noindex');
  assert.equal(text, W39);

  // No end time: the default, and a POST is refused the same way.
  const post = await run('/contact', { config: state(), method: 'POST' });
  assert.equal(post.response.status, 503);
  assert.equal(post.response.headers.get('retry-after'), '60');
  // HEAD: the status without a body.
  const head = await run('/contact', { config: state(), method: 'HEAD' });
  assert.equal(head.response.status, 503);
  // The W39 page unreadable: a plain line, still 503.
  const plain = await run('/contact', { config: state(), page: null });
  assert.equal(plain.response.status, 503);
  assert.equal(plain.response.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.match(plain.text, /Try again in a minute/);
  // Behind Access the page redirects to sign in: not followed, the plain line instead.
  const access = await run('/contact', { config: state(), page: 'access' });
  assert.equal(access.response.status, 503);
  assert.match(access.text, /Try again in a minute/);
  assert.doesNotMatch(access.text, /Sign in/);
  assert.equal(access.response.headers.get('content-type'), 'text/plain; charset=utf-8');
});

/** The seven security headers the site sends (`_headers`); each must reach the 503. */
const SITE_SECURITY = {
  'content-security-policy': "default-src 'self'",
  'strict-transport-security': 'max-age=63072000',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=()',
  'cross-origin-opener-policy': 'same-origin',
};

test('the 503 carries the security headers the site sends with its W39 page', async () => {
  const { response } = await run('/contact', { config: state(), page: 'headers' });
  assert.equal(response.status, 503);
  for (const [name, value] of Object.entries(SITE_SECURITY)) {
    assert.equal(response.headers.get(name), value, name);
  }
  // Its own caching and status headers win over the page's.
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('set-cookie'), null);
});

test('maintenance on: an exempt form (the safety report) passes through', async () => {
  const { response, text } = await run('/help/report', { config: state() });
  assert.equal(response.status, 200);
  assert.equal(text, 'the page');
});

test('the config cannot be read: fail open, the page is served', async () => {
  for (const config of [new TypeError('down'), 500, { nope: true }, state({ exempt_forms: 'x' })]) {
    const { response } = await run('/contact', { config });
    assert.equal(response.status, 200, String(config));
  }
});

test("the config read carries the origin secret and the caller's address (P-0280)", async () => {
  const { response, calls } = await run('/contact', { config: state() });
  assert.equal(response.status, 503);
  assert.equal(calls.configHeaders.get('x-origin-secret'), SECRET);
  assert.equal(calls.configHeaders.get('x-real-ip'), '203.0.113.7');
  assert.equal(calls.configHeaders.get('cf-connecting-ip'), '203.0.113.7');
});

test('no origin secret: fail open without reading the config', async () => {
  for (const workerEnv of [
    { ...env, ORIGIN_SHARED_SECRET: undefined },
    { ...env, ORIGIN_SHARED_SECRET: '' },
  ]) {
    const { response, calls } = await run('/contact', { config: state(), workerEnv });
    assert.equal(response.status, 200);
    // Only the page itself was fetched: the config was never read.
    assert.deepEqual([...calls], ['https://example.test/contact']);
  }
});

test('a path not listed, or no setup, never reads the config', async () => {
  const unlisted = await run('/how-it-works', { config: state() });
  assert.equal(unlisted.response.status, 200);
  assert.deepEqual(unlisted.calls, ['https://example.test/how-it-works']);
  for (const workerEnv of [
    { CONFIG_URL },
    { ...env, CONFIG_URL: '' },
    { CONFIG_URL, FORMS: 'not json' },
    { CONFIG_URL, FORMS: '[1]' },
  ]) {
    const { response, calls } = await run('/contact', { config: state(), workerEnv });
    assert.equal(response.status, 200);
    // Only the page itself was fetched: the config was never read.
    assert.deepEqual([...calls], ['https://example.test/contact']);
  }
});

test('route matching follows Cloudflare: a trailing * is a prefix, otherwise exact', () => {
  const forms = { 'example.test/contact*': 'contact', 'example.test/report': 'safety_report' };
  assert.equal(matchedForm(new URL('https://example.test/contact'), forms), 'contact');
  assert.equal(matchedForm(new URL('https://example.test/contact/x'), forms), 'contact');
  assert.equal(matchedForm(new URL('https://example.test/report'), forms), 'safety_report');
  assert.equal(matchedForm(new URL('https://example.test/report/x'), forms), null);
  assert.equal(matchedForm(new URL('https://other.test/contact'), forms), null);
});

test('Retry-After: seconds to the end, at least 1; the default without one or after it', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');
  assert.equal(retryAfter('2026-12-10T12:10:00Z', now), 600);
  assert.equal(retryAfter('2026-12-10T12:00:00.200Z', now), 1);
  assert.equal(retryAfter('2026-12-10T11:00:00Z', now), 60);
  assert.equal(retryAfter(null, now), 60);
  assert.equal(retryAfter('soon', now), 60);
});
